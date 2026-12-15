import { Context, Service } from 'cordis';
import {
  createDockview,
  type AddPanelOptions,
  type DockviewApi,
  type IContentRenderer,
} from 'dockview-core';
import type { Dispose, LayoutService, PanelSpec, SidebarLocation } from '@vplatform/contracts';

type PanelFactory = (container: HTMLElement, params?: Record<string, unknown>) => Dispose | void;
type DockZone = NonNullable<PanelSpec['location']>;

class DockviewPanelRenderer implements IContentRenderer {
  readonly element: HTMLElement;
  private disposeInner: Dispose | undefined;
  private readonly factory: PanelFactory;

  constructor(factory: PanelFactory) {
    this.factory = factory;
    this.element = document.createElement('div');
    this.element.className = 'vp-panel-host';
  }

  init(parameters: { params?: Record<string, unknown> }): void {
    const maybeDispose = this.factory(this.element, parameters.params);
    if (typeof maybeDispose === 'function') {
      this.disposeInner = maybeDispose;
    }
  }

  dispose(): void {
    this.disposeInner?.();
    this.disposeInner = undefined;
  }
}

/**
 * Cordis `LayoutService` backed by `dockview-core` in browser/micro-client DOM,
 * with spatial 4-zone docking (`left` / `center` / `right` / `bottom`), VEdit UI-Mosaic
 * 8px card gaps, and a deterministic headless state model for Node.js tests.
 */
export class LayoutKernelService extends Service implements LayoutService {
  private readonly factories = new Map<string, PanelFactory>();
  private readonly panels = new Map<string, PanelSpec>();
  private dockview: DockviewApi | undefined;
  private container: HTMLElement | undefined;
  private vncCrisp = false;
  private readonly sizedZones = new Set<DockZone>();
  private detachTabMenu: Dispose | undefined;

  constructor(ctx: Context, options?: { container?: HTMLElement; vncCrisp?: boolean }) {
    super(ctx, 'layout');
    this.vncCrisp = options?.vncCrisp ?? false;
    if (options?.container) {
      this.attachContainer(options.container);
    }
  }

  attachContainer(container: HTMLElement): void {
    this.container = container;
    this.applyVncCrispClass();
    this.dockview = createDockview(container, {
      defaultRenderer: 'always',
      theme: {
        name: 'vplatform-mosaic',
        className: 'vp-dockview-theme',
        gap: 8,
      },
      createComponent: (opts) => {
        const factory =
          this.factories.get(opts.name) ??
          ((el) => {
            el.textContent = `Panel '${opts.name}' awaiting plugin activation.`;
          });
        return new DockviewPanelRenderer(factory);
      },
    });
    this.dockview.onDidRemovePanel((panel) => {
      this.panels.delete(panel.id);
      this.ctx[Context.root].emit('layout/visibilityChanged');
    });
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      this.dockview.layout(container.clientWidth, container.clientHeight);
    }
    this.dockview.onDidLayoutChange(() => {
      this.applyPendingZoneProportions();
    });

    this.detachTabMenu?.();
    const onTabContextMenu = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      const tabEl = target?.closest?.('.dv-tab') as HTMLElement | null;
      if (!tabEl || !this.dockview) return;
      const contextMenu = this.ctx.get('contextMenu');
      if (!contextMenu) return;

      // Locate matching panel by DOM tab containment.
      let matchedPanel = this.dockview.panels.find((p) => {
        const el = (p.view as { tab?: { element?: HTMLElement } })?.tab?.element;
        return el && (el === tabEl || tabEl.contains(el) || el.contains(tabEl));
      });
      if (!matchedPanel) {
        const label = tabEl.textContent?.replace(/×\s*$/, '').trim();
        matchedPanel = this.dockview.panels.find((p) => p.title === label);
      }
      if (!matchedPanel) return;

      ev.preventDefault();
      ev.stopPropagation();
      const groupPanels = matchedPanel.group?.panels ?? [];
      const panelId = matchedPanel.id;
      contextMenu.show({ x: ev.clientX, y: ev.clientY }, [
        {
          label: `Close ${matchedPanel.title || 'Panel'}`,
          action: () => this.closePanel(panelId),
        },
        {
          label: 'Close Other Panels in Group',
          disabled: groupPanels.length <= 1,
          tooltip: groupPanels.length <= 1 ? 'No other panels in this group' : undefined,
          action: () => {
            for (const sibling of [...groupPanels]) {
              if (sibling.id !== panelId) this.closePanel(sibling.id);
            }
          },
        },
        { separator: true },
        {
          label: 'Reset Default Layout',
          action: () => {
            void this.ctx.get('command')?.executeCommand('workbench.resetLayout').catch(() => {});
          },
        },
      ]);
    };
    container.addEventListener('contextmenu', onTabContextMenu);
    this.detachTabMenu = () => container.removeEventListener('contextmenu', onTabContextMenu);
    this.ctx.effect(() => () => {
      this.detachTabMenu?.();
      this.detachTabMenu = undefined;
    });
  }

  registerPanelComponent(component: string, factory: PanelFactory): Dispose {
    this.factories.set(component, factory);
    let disposed = false;
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      if (this.factories.get(component) === factory) {
        this.factories.delete(component);
      }
    };
    const off = this.ctx.effect(() => cleanup);
    return () => {
      cleanup();
      off();
    };
  }

  private findLivePanelInZone(zone: DockZone): string | undefined {
    if (!this.dockview) return undefined;
    for (const [id, spec] of this.panels) {
      if ((spec.location ?? 'center') === zone && this.dockview.getPanel(id)) {
        return id;
      }
    }
    return undefined;
  }

  private buildDockviewAddOptions(spec: PanelSpec): AddPanelOptions {
    const zone: DockZone = spec.location ?? 'center';
    const inactive = spec.params?.inactive === true;
    const base: AddPanelOptions = {
      id: spec.id,
      component: spec.component,
      title: spec.title,
      params: spec.params,
      inactive,
    };

    // 1. If the target zone already has an open panel, dock as a sibling tab in the same group.
    const sameZone = this.findLivePanelInZone(zone);
    if (sameZone) {
      return {
        ...base,
        floating: false,
        position: { referencePanel: sameZone, direction: 'within' },
      };
    }

    const centerAnchor = this.findLivePanelInZone('center');
    const leftAnchor = this.findLivePanelInZone('left');
    const rightAnchor = this.findLivePanelInZone('right');
    const bottomAnchor = this.findLivePanelInZone('bottom');

    // 2. Otherwise anchor spatially relative to center (or available neighbor) with VEdit IDE proportions.
    if (zone === 'left') {
      const ref = centerAnchor ?? bottomAnchor ?? rightAnchor;
      return ref
        ? {
            ...base,
            floating: false,
            position: { referencePanel: ref, direction: 'left' },
            initialWidth: 270,
            minimumWidth: 180,
          }
        : { ...base, initialWidth: 270, minimumWidth: 180 };
    }

    if (zone === 'right') {
      const ref = centerAnchor ?? bottomAnchor ?? leftAnchor;
      return ref
        ? {
            ...base,
            floating: false,
            position: { referencePanel: ref, direction: 'right' },
            initialWidth: 320,
            minimumWidth: 200,
          }
        : { ...base, initialWidth: 320, minimumWidth: 200 };
    }

    if (zone === 'bottom') {
      const ref = centerAnchor ?? rightAnchor ?? leftAnchor;
      return ref
        ? {
            ...base,
            floating: false,
            position: { referencePanel: ref, direction: 'below' },
            initialHeight: 240,
            minimumHeight: 130,
          }
        : { ...base, initialHeight: 240, minimumHeight: 130 };
    }

    // zone === 'center'
    if (leftAnchor) {
      return {
        ...base,
        floating: false,
        position: { referencePanel: leftAnchor, direction: 'right' },
      };
    }
    if (rightAnchor) {
      return {
        ...base,
        floating: false,
        position: { referencePanel: rightAnchor, direction: 'left' },
      };
    }
    if (bottomAnchor) {
      return {
        ...base,
        floating: false,
        position: { referencePanel: bottomAnchor, direction: 'above' },
      };
    }
    return base;
  }

  private applyPendingZoneProportions(): void {
    if (!this.dockview || this.dockview.groups.length <= 1) return;
    const totalW = this.dockview.width;
    const totalH = this.dockview.height;
    if (totalW <= 100 || totalH <= 100) return;

    const leftId = this.findLivePanelInZone('left');
    if (leftId && !this.sizedZones.has('left')) {
      const leftPanel = this.dockview.getPanel(leftId);
      if (leftPanel?.group) {
        const targetW = Math.min(276, Math.max(220, Math.round(totalW * 0.195)));
        this.sizedZones.add('left');
        leftPanel.group.api.setSize({ width: targetW });
      }
    }

    const rightId = this.findLivePanelInZone('right');
    if (rightId && !this.sizedZones.has('right')) {
      const rightPanel = this.dockview.getPanel(rightId);
      if (rightPanel?.group) {
        const targetW = Math.min(340, Math.max(240, Math.round(totalW * 0.24)));
        this.sizedZones.add('right');
        rightPanel.group.api.setSize({ width: targetW });
      }
    }

    const bottomId = this.findLivePanelInZone('bottom');
    if (bottomId && !this.sizedZones.has('bottom')) {
      const bottomPanel = this.dockview.getPanel(bottomId);
      if (bottomPanel?.group) {
        const targetH = Math.min(235, Math.max(175, Math.round(totalH * 0.285)));
        this.sizedZones.add('bottom');
        bottomPanel.group.api.setSize({ height: targetH });
      }
    }
  }

  private readonly hidden = new Set<SidebarLocation>();

  isZoneVisible(zone: SidebarLocation): boolean {
    return !this.hidden.has(zone) && [...this.panels.values()].some(p => p.location === zone);
  }

  setZoneVisible(zone: SidebarLocation, visible: boolean): void {
    if (visible === !this.hidden.has(zone)) return;
    // Hide the live Dockview group so its active tab, editor and terminal survive.
    for (const group of this.dockview?.groups ?? []) {
      if (group.api.location.type !== 'grid') continue;
      const locations = group.panels.map(p => this.panels.get(p.id)?.location ?? 'center');
      if (locations.includes('center') || locations[0] !== zone) continue;
      group.api.setVisible(visible);
    }
    if (visible) this.hidden.delete(zone);
    else this.hidden.add(zone);
    this.ctx[Context.root].emit('layout/visibilityChanged');
  }

  openPanel(spec: PanelSpec): Dispose {
    if (spec.location && spec.location !== 'center' && spec.params?.inactive !== true) {
      this.setZoneVisible(spec.location, true);
    }
    const existingPanel = this.dockview?.getPanel(spec.id);
    if (existingPanel) {
      this.panels.set(spec.id, spec);
      if (spec.params?.inactive !== true) {
        existingPanel.api.setActive();
      }
    } else if (this.dockview) {
      const zone: DockZone = spec.location ?? 'center';
      const isNewZoneGroup = !this.findLivePanelInZone(zone);
      if (isNewZoneGroup) {
        this.sizedZones.delete(zone);
      }
      const opts = this.buildDockviewAddOptions(spec);
      this.panels.set(spec.id, spec);
      this.dockview.addPanel(opts);
      this.ctx[Context.root].emit('layout/visibilityChanged');
      if (isNewZoneGroup) {
        this.applyPendingZoneProportions();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => this.applyPendingZoneProportions());
        }
      }
    } else {
      this.panels.set(spec.id, spec);
    }

    let disposed = false;
    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      this.closePanel(spec.id);
    };
    const off = this.ctx.effect(() => cleanup);
    return () => {
      cleanup();
      off();
    };
  }

  closePanel(panelId: string): void {
    this.panels.delete(panelId);
    const existing = this.dockview?.getPanel(panelId);
    if (existing) {
      existing.api.close();
    }
  }

  listPanels(): ReadonlyArray<PanelSpec> {
    return Array.from(this.panels.values());
  }

  setVncCrispMode(enabled: boolean): void {
    this.vncCrisp = enabled;
    this.applyVncCrispClass();
  }

  isVncCrispMode(): boolean {
    return this.vncCrisp;
  }

  exportLayoutJson(): Record<string, unknown> {
    if (this.dockview) {
      return this.dockview.toJSON() as unknown as Record<string, unknown>;
    }
    return {
      headless: true,
      vncCrisp: this.vncCrisp,
      panels: Array.from(this.panels.values()),
    };
  }

  restoreLayoutJson(layout: Record<string, unknown>): void {
    if (this.dockview && !('headless' in layout)) {
      this.dockview.fromJSON(layout as never);
    }
  }

  private applyVncCrispClass(): void {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.classList.toggle('vp-vnc-crisp', this.vncCrisp);
    }
    if (this.container) {
      this.container.classList.toggle('vp-vnc-crisp', this.vncCrisp);
    }
  }
}
