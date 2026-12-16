const workbench = 'app://workbench/index.html';
export const basicEditorURL = workbench + '?editor=basic';

// Keep failure reporting in the main process: a dead renderer cannot show a toast.
export function watchRenderer(win, dialog, log = console.error) {
  const contents = win.webContents;
  let previousTitle;
  win.on('unresponsive', () => {
    if (previousTitle !== undefined || win.isDestroyed()) return;
    log('[vplatform-shell] renderer unresponsive');
    previousTitle = win.getTitle();
    win.setTitle('VPlatform — Workbench not responding');
  });
  win.on('responsive', () => {
    if (previousTitle === undefined || win.isDestroyed()) return;
    win.setTitle(previousTitle);
    previousTitle = undefined;
    log('[vplatform-shell] renderer responsive again');
  });
  // A wedged process can remain alive without emitting either Electron event.
  // Keep at most one unanswered probe and warn once per stall, never auto-reload.
  let timer;
  let pending;
  function stop() {
    clearInterval(timer);
    pending = undefined;
  }
  win.once('closed', stop);
  contents.on('did-finish-load', () => {
    stop();
    let missed = 0;
    timer = setInterval(() => {
      if (win.isDestroyed()) return stop();
      if (pending) {
        if (++missed === 2) {
          const detail = `Renderer PID ${contents.getOSProcessId()} has not responded for 10 seconds.`;
          log('[vplatform-shell] ' + detail);
          void dialog.showMessageBox(win, {
            type: 'warning', title: 'VPlatform', message: 'The workbench is not responding.',
            detail: detail + '\nWaiting keeps this window open. Start with --basic-editor to bypass Monaco and external plugins.',
            buttons: ['Keep Waiting'],
          }).catch(error => log('[vplatform-shell] Could not show warning', error));
        }
        return;
      }
      const probe = contents.executeJavaScript('true');
      pending = probe;
      const finish = () => {
        if (pending !== probe) return;
        if (missed >= 2) log('[vplatform-shell] renderer answered again');
        pending = undefined;
        missed = 0;
      };
      probe.then(finish, finish);
    }, 5000);
  });
  contents.on('render-process-gone', async (_event, { reason, exitCode }) => {
    stop();
    if (reason === 'clean-exit' || win.isDestroyed()) return;
    previousTitle = undefined;
    const detail = `Renderer stopped (reason=${reason}, exitCode=${exitCode})`;
    log('[vplatform-shell] ' + detail);
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'error', title: 'VPlatform',
        message: reason === 'oom' ? 'The workbench ran out of memory.' : 'The workbench stopped unexpectedly.',
        detail: detail + '\nUnsaved changes may be lost. The basic editor skips Monaco and external plugins.',
        buttons: ['Reload with Basic Editor', 'Reload', 'Close'],
        defaultId: 0, cancelId: 2,
      });
      if (win.isDestroyed()) return;
      if (response === 2) win.close();
      else await win.loadURL(response === 0 ? basicEditorURL : workbench);
    } catch (error) {
      log('[vplatform-shell] Could not reopen workbench', error);
    }
  });
}
