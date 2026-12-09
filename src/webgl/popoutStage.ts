/**
 * Borderless pop-out stage window for a second monitor or projector.
 *
 * It mirrors the live canvas through `canvas.captureStream(60)` into a full-bleed muted <video>
 * in a same-origin popup: no second WebGL context, no duplicated shaders. Keys inside the stage:
 * F or double-click toggles fullscreen, C toggles contain / cover. The cursor hides after 2 s
 * without mouse movement.
 *
 * Teardown (stage closed by the user, Close Stage, or the main window unloading) stops every
 * MediaStreamTrack, detaches the video's srcObject and drops the window reference. While an
 * offline render owns the canvas the stream is stopped and the stage shows a notice; it is
 * re-captured when the render ends.
 */

export const STAGE_WINDOW_NAME = 'vektor-dsp-stage';
const STAGE_WINDOW_FEATURES = 'popup=yes,width=1280,height=720';
const CAPTURE_FPS = 60;
const CURSOR_HIDE_MS = 2000;
const CLOSED_POLL_MS = 500;

export type StageFit = 'contain' | 'cover';

type StageListener = (open: boolean) => void;

export class PopoutStage {
  private win: Window | null = null;
  private video: HTMLVideoElement | null = null;
  private notice: HTMLDivElement | null = null;
  private stream: MediaStream | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private fit: StageFit = 'contain';
  private suspended = false;
  private cursorTimer = 0;
  private closedPoll = 0;
  private readonly listeners = new Set<StageListener>();
  /** Every track this stage ever created, for the leak check (tests / diagnostics). */
  private readonly createdTracks: MediaStreamTrack[] = [];

  isOpen(): boolean {
    return this.win !== null;
  }

  isSuspended(): boolean {
    return this.suspended;
  }

  /** Tracks still live (not stopped). Expected 0 after close. */
  liveTrackCount(): number {
    let n = 0;
    for (const t of this.createdTracks) if (t.readyState === 'live') n++;
    return n;
  }

  onChange(listener: StageListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const l of this.listeners) l(this.win !== null);
  }

  /**
   * Opens (or focuses) the stage and mirrors `canvas` into it. Call from a click handler (popups
   * need user activation). Returns an error message, or null on success.
   */
  open(canvas: HTMLCanvasElement, options: { suspended?: boolean } = {}): string | null {
    if (this.win && !this.win.closed) {
      this.win.focus();
      return null;
    }
    if (typeof canvas.captureStream !== 'function') {
      return 'This browser cannot stream a canvas (captureStream is missing).';
    }
    const win = window.open('', STAGE_WINDOW_NAME, STAGE_WINDOW_FEATURES);
    if (!win) return 'The browser blocked the stage window. Allow pop-ups for this site and try again.';

    this.win = win;
    this.canvas = canvas;
    this.suspended = Boolean(options.suspended);
    this.buildDocument(win);
    if (!this.suspended) this.attachStream();
    else this.showNotice('Stage paused while an offline render runs.');

    win.addEventListener('pagehide', this.handleStageClosed);
    win.addEventListener('beforeunload', this.handleStageClosed);
    // pagehide does not fire reliably for every way a popup can close: poll as a backstop
    this.closedPoll = window.setInterval(() => {
      if (this.win && this.win.closed) this.teardown(false);
    }, CLOSED_POLL_MS);
    this.emit();
    return null;
  }

  /** Closes the stage window and releases everything. */
  close(): void {
    this.teardown(true);
  }

  /** Stops the mirror (an offline render is about to resize and own the canvas). */
  suspend(): void {
    if (!this.win || this.suspended) return;
    this.suspended = true;
    this.detachStream();
    this.showNotice('Stage paused while an offline render runs. It resumes when the render ends.');
  }

  /** Re-captures the canvas after an offline render. */
  resume(): void {
    if (!this.win || !this.suspended) return;
    this.suspended = false;
    this.showNotice(null);
    this.attachStream();
  }

  private buildDocument(win: Window): void {
    const doc = win.document;
    // Reused window (same name): start from an empty document either way
    doc.head.replaceChildren();
    doc.body.replaceChildren();
    // After clearing <head>: the title setter creates the <title> element there
    doc.title = 'Vektor DSP · Stage';
    const style = doc.createElement('style');
    style.textContent = `
      html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000000; overflow: hidden; }
      body { cursor: default; }
      body.cursor-hidden, body.cursor-hidden * { cursor: none !important; }
      video { position: fixed; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000000; display: block; }
      video.fit-cover { object-fit: cover; }
      #stage-hint, #stage-notice { position: fixed; left: 50%; transform: translateX(-50%); font: 12px/1.4 system-ui, sans-serif; color: rgba(255,255,255,0.75); background: rgba(0,0,0,0.6); padding: 6px 12px; border-radius: 6px; pointer-events: none; transition: opacity 0.6s; }
      #stage-hint { bottom: 16px; }
      #stage-notice { top: 50%; transform: translate(-50%, -50%); font-size: 14px; color: #fbbf24; }
      .faded { opacity: 0; }
    `;
    doc.head.appendChild(style);

    const video = doc.createElement('video');
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-label', 'Vektor DSP stage output');
    doc.body.appendChild(video);
    this.video = video;

    const hint = doc.createElement('div');
    hint.id = 'stage-hint';
    hint.textContent = 'F or double-click: fullscreen · C: fit / fill';
    doc.body.appendChild(hint);
    win.setTimeout(() => hint.classList.add('faded'), 3500);

    const notice = doc.createElement('div');
    notice.id = 'stage-notice';
    notice.hidden = true;
    doc.body.appendChild(notice);
    this.notice = notice;

    this.applyFit();

    doc.addEventListener('keydown', this.handleKeyDown);
    doc.addEventListener('dblclick', this.toggleFullscreen);
    doc.addEventListener('mousemove', this.handleMouseMove);
    this.handleMouseMove();
  }

  private attachStream(): void {
    if (!this.canvas || !this.video) return;
    this.detachStream();
    const stream = this.canvas.captureStream(CAPTURE_FPS);
    this.stream = stream;
    // Keep only tracks that could still leak (stopped ones need no tracking)
    for (let i = this.createdTracks.length - 1; i >= 0; i--) {
      if (this.createdTracks[i].readyState === 'ended') this.createdTracks.splice(i, 1);
    }
    for (const t of stream.getTracks()) this.createdTracks.push(t);
    this.video.srcObject = stream;
    this.video.play().catch(() => {
      // Muted autoplay is always allowed; a rejection only means the stage closed meanwhile
    });
  }

  private detachStream(): void {
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    if (this.video) this.video.srcObject = null;
  }

  private showNotice(text: string | null): void {
    if (!this.notice) return;
    this.notice.textContent = text ?? '';
    this.notice.hidden = text === null;
  }

  private applyFit(): void {
    if (this.video) this.video.classList.toggle('fit-cover', this.fit === 'cover');
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === 'f') {
      e.preventDefault();
      this.toggleFullscreen();
    } else if (key === 'c') {
      e.preventDefault();
      this.fit = this.fit === 'contain' ? 'cover' : 'contain';
      this.applyFit();
    }
  };

  private toggleFullscreen = (): void => {
    const doc = this.win?.document;
    if (!doc) return;
    if (doc.fullscreenElement) {
      void doc.exitFullscreen().catch(() => {});
    } else {
      void doc.documentElement.requestFullscreen().catch(() => {});
    }
  };

  private handleMouseMove = (): void => {
    const win = this.win;
    if (!win) return;
    win.document.body.classList.remove('cursor-hidden');
    if (this.cursorTimer) win.clearTimeout(this.cursorTimer);
    this.cursorTimer = win.setTimeout(() => {
      this.win?.document.body.classList.add('cursor-hidden');
    }, CURSOR_HIDE_MS);
  };

  private handleStageClosed = (): void => {
    this.teardown(false);
  };

  private teardown(closeWindow: boolean): void {
    const win = this.win;
    if (!win) return;
    this.detachStream();
    if (this.closedPoll) window.clearInterval(this.closedPoll);
    this.closedPoll = 0;
    try {
      if (this.cursorTimer) win.clearTimeout(this.cursorTimer);
      win.removeEventListener('pagehide', this.handleStageClosed);
      win.removeEventListener('beforeunload', this.handleStageClosed);
      win.document.removeEventListener('keydown', this.handleKeyDown);
      win.document.removeEventListener('dblclick', this.toggleFullscreen);
      win.document.removeEventListener('mousemove', this.handleMouseMove);
    } catch {
      // The window may already be gone
    }
    this.cursorTimer = 0;
    this.video = null;
    this.notice = null;
    this.canvas = null;
    this.win = null;
    this.suspended = false;
    if (closeWindow && !win.closed) win.close();
    this.emit();
  }
}

export const popoutStage = new PopoutStage();
