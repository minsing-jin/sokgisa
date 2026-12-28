/**
 * Bot-free local audio capture (microphone + optional browser tab/system audio
 * via getDisplayMedia) with continuous local Blob retention so ANY timestamp in
 * the notes or final minutes can replay a 3-5 second audio snippet instantaneously.
 */
export class LocalAudioSession {
  private mediaRecorder: MediaRecorder | null = null;
  private audioCtx: AudioContext | null = null;
  private streams: MediaStream[] = [];
  private chunks: Blob[] = [];
  private audioUrl: string | null = null;
  private externalUrl: string | null = null;
  private liveAudio: HTMLAudioElement | null = null;
  private player: HTMLAudioElement | null = null;
  private stopTimer: number | null = null;
  private startedAtMs = 0;
  async start(options: { captureTabAudio: boolean }): Promise<{
    stream: MediaStream;
    hasTabAudio: boolean;
  }> {
    this.dispose();
    const micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.streams.push(micStream);

    let mixedStream = micStream;
    let hasTabAudio = false;

    if (options.captureTabAudio && navigator.mediaDevices.getDisplayMedia) {
      try {
        const displayStream = await navigator.mediaDevices.getDisplayMedia({
          video: true, // browsers require video:true to expose tab/system audio
          audio: true,
        });
        this.streams.push(displayStream);
        const tabAudioTracks = displayStream.getAudioTracks();
        // Drop video tracks immediately — we only want audio
        displayStream.getVideoTracks().forEach((t) => t.stop());

        if (tabAudioTracks.length > 0) {
          hasTabAudio = true;
          this.audioCtx = new AudioContext();
          const dest = this.audioCtx.createMediaStreamDestination();
          this.audioCtx.createMediaStreamSource(micStream).connect(dest);
          this.audioCtx
            .createMediaStreamSource(new MediaStream(tabAudioTracks))
            .connect(dest);
          mixedStream = dest.stream;
        }
      } catch {
        // User cancelled tab picker — gracefully continue with microphone only
      }
    }

    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : '';

    this.chunks = [];
    this.startedAtMs = Date.now();
    this.mediaRecorder = new MediaRecorder(
      mixedStream,
      mimeType ? { mimeType } : undefined,
    );
    this.mediaRecorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };
    this.mediaRecorder.start(1000);
    return { stream: mixedStream, hasTabAudio };
  }
  async startExternalAudio(url: string, startSec = 0): Promise<boolean> {
    this.dispose();
    this.externalUrl = url;
    const audio = new Audio(url);
    audio.preload = 'auto';
    this.liveAudio = audio;
    try {
      if (startSec > 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        audio.onloadedmetadata = () => {
          audio.currentTime = startSec;
          resolve();
        };
        audio.onerror = () => resolve();
        await promise;
      }
      await audio.play();
      this.startedAtMs = Date.now() - startSec * 1000;
      return true;
    } catch {
      this.startedAtMs = Date.now() - startSec * 1000;
      return false;
    }
  }

  seekExternalAudio(sec: number): void {
    if (this.liveAudio) {
      this.liveAudio.currentTime = Math.max(0, sec);
    }
    this.startedAtMs = Date.now() - Math.max(0, sec) * 1000;
  }

  getElapsedSec(): number {
    if (this.liveAudio && !Number.isNaN(this.liveAudio.currentTime)) {
      return this.liveAudio.currentTime;
    }
    if (!this.startedAtMs) return 0;
    return (Date.now() - this.startedAtMs) / 1000;
  }

  async stop(): Promise<string | null> {
    if (this.liveAudio) {
      this.liveAudio.pause();
      this.liveAudio = null;
    }
    const rec = this.mediaRecorder;
    if (rec && rec.state !== 'inactive') {
      const { promise, resolve } = Promise.withResolvers<void>();
      rec.addEventListener('stop', () => resolve(), { once: true });
      rec.stop();
      await promise;
    }
    this.releaseStreams();
    return this.externalUrl ?? this.rebuildBlobUrl();
  }
  /**
   * Plays a short snippet centered around `timestampSec` (works BOTH during
   * live recording for F1 3-second rewind and after the meeting ends).
   */
  async playSnippet(
    timestampSec: number,
    durationSec = 4,
    onEnd?: () => void,
  ): Promise<boolean> {
    const url = this.externalUrl ?? this.rebuildBlobUrl();
    if (!url) return false;

    this.stopPlayback();
    const audio = new Audio(url);
    this.player = audio;
    const seekTo = Math.max(0, timestampSec - 1);

    try {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      audio.onloadedmetadata = () => {
        audio.currentTime = Math.min(seekTo, Math.max(0, (audio.duration || seekTo) - 0.5));
        audio.play().then(resolve).catch(reject);
      };
      audio.onerror = () => reject(new Error('Audio snippet playback failed'));
      await promise;
      this.stopTimer = window.setTimeout(() => {
        this.stopPlayback();
        onEnd?.();
      }, durationSec * 1000);

      audio.onended = () => {
        this.stopPlayback();
        onEnd?.();
      };
      return true;
    } catch {
      this.stopPlayback();
      return false;
    }
  }

  stopPlayback(): void {
    if (this.stopTimer !== null) {
      window.clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    if (this.player) {
      this.player.pause();
      this.player = null;
    }
  }

  hasAudio(): boolean {
    return Boolean(this.externalUrl) || this.chunks.length > 0;
  }

  dispose(): void {
    this.stopPlayback();
    if (this.liveAudio) {
      this.liveAudio.pause();
      this.liveAudio = null;
    }
    this.releaseStreams();
    if (this.audioUrl) {
      URL.revokeObjectURL(this.audioUrl);
      this.audioUrl = null;
    }
    this.externalUrl = null;
    this.chunks = [];
    this.startedAtMs = 0;
  }

  private rebuildBlobUrl(): string | null {
    if (this.chunks.length === 0) return null;
    if (this.audioUrl) URL.revokeObjectURL(this.audioUrl);
    const blob = new Blob(this.chunks, {
      type: this.chunks[0]?.type || 'audio/webm',
    });
    this.audioUrl = URL.createObjectURL(blob);
    return this.audioUrl;
  }

  private releaseStreams(): void {
    this.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    this.streams = [];
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
    this.mediaRecorder = null;
  }
}
