/**
 * Bot-free local audio capture (microphone + optional browser tab/system audio,
 * OR a real local audio file streamed live through Web Audio into the exact same
 * MediaStream pipeline for blind testing without any pre-transcribed JSON).
 */
export class LocalAudioSession {
  private mediaRecorder: MediaRecorder | null = null;
  private audioCtx: AudioContext | null = null;
  private streams: MediaStream[] = [];
  private chunks: Blob[] = [];
  private audioUrl: string | null = null;
  private externalUrl: string | null = null;
  private ownsExternalUrl = false;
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
          video: true,
          audio: true,
        });
        this.streams.push(displayStream);
        const tabAudioTracks = displayStream.getAudioTracks();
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
        // User cancelled tab picker — continue with microphone only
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
      if (ev.data.size > 0) this.chunks.push(ev.data);
    };
    this.mediaRecorder.start(1000);
    return { stream: mixedStream, hasTabAudio };
  }

  /**
   * Streams a real audio file (File or URL) live through AudioContext into a real
   * MediaStream, feeding the EXACT same commercial STT adapters as a live mic!
   * Zero pre-transcribed JSON; genuinely blind real-time transcription.
   */
  async startFromAudioFile(
    source: File | string,
    startSec = 0,
  ): Promise<{ stream: MediaStream; url: string }> {
    this.dispose();
    const url = typeof source === 'string' ? source : URL.createObjectURL(source);
    this.externalUrl = url;
    this.ownsExternalUrl = typeof source !== 'string';

    const audio = new Audio(url);
    audio.crossOrigin = 'anonymous';
    audio.preload = 'auto';
    this.liveAudio = audio;

    const ctx = new AudioContext();
    this.audioCtx = ctx;
    const node = ctx.createMediaElementSource(audio);
    const dest = ctx.createMediaStreamDestination();
    node.connect(dest);
    node.connect(ctx.destination); // user hears the real meeting audio live

    if (startSec > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      audio.onloadedmetadata = () => {
        audio.currentTime = startSec;
        resolve();
      };
      audio.onerror = () => resolve();
      await promise;
    }

    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    await audio.play().catch(() => {});
    this.startedAtMs = Date.now() - startSec * 1000;
    return { stream: dest.stream, url };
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
    if (this.externalUrl && this.ownsExternalUrl) {
      URL.revokeObjectURL(this.externalUrl);
    }
    this.externalUrl = null;
    this.ownsExternalUrl = false;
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
