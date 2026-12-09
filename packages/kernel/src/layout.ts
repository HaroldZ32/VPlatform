import { Context, Service } from 'cordis';
import { createDockview, type DockviewApi, type IContentRenderer } from 'dockview-core';
import type { Dispose, LayoutService, PanelSpec } from '@vplatform/contracts';

type PanelFactory = (container: HTMLElement, params?: Record<string, unknown>) => Dispose | void;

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
 * with a deterministic headless state model for Node.js tests.
 */
export class LayoutKernelService extends Service implements LayoutService {
  private readonly factories = new Map<string, PanelFactory>();
  private readonly panels = new Map<string, PanelSpec>();
  private dockview: DockviewApi | undefined;
  private container: HTMLElement | undefined;
  private vncCrisp = false;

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
      createComponent: (opts) => {
        const factory =
          this.factories.get(opts.name) ??
          ((el) => {
            el.textContent = `Panel '${opts.name}' awaiting plugin activation.`;
          });
        return new DockviewPanelRenderer(factory);
      },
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

  openPanel(spec: PanelSpec): Dispose {
    this.panels.set(spec.id, spec);
    if (this.dockview) {
      const existing = this.dockview.getPanel(spec.id);
      if (existing) {
        existing.api.setActive();
      } else {
        this.dockview.addPanel({
          id: spec.id,
          component: spec.component,
          title: spec.title,
          params: spec.params,
        });
      }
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
