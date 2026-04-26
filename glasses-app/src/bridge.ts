/**
 * Even Hub Bridge Adapter
 * ========================
 * Provides an interface to work with Even Realities G2 smart glasses.
 * When running in the simulator/browser, it uses a mock bridge.
 * When running inside the real Even Hub WebView, it uses the actual SDK.
 */

// ---- Types ----
export interface GlassesBridge {
  isReal: boolean;
  init(): Promise<void>;
  createUI(): Promise<boolean>;
  updateSubtitle(text: string): Promise<boolean>;
  startMic(): Promise<boolean>;
  stopMic(): Promise<boolean>;
  onAudioData(callback: (pcm: Uint8Array) => void): () => void;
  shutdown(): Promise<void>;
}

// ---- Attempt to load the real SDK (may fail in browser) ----
let sdkModule: typeof import('@evenrealities/even_hub_sdk') | null = null;

async function tryLoadSDK() {
  try {
    sdkModule = await import('@evenrealities/even_hub_sdk');
    return true;
  } catch {
    return false;
  }
}


// ---- Mock bridge (for browser/simulator testing) ----
function createMockBridge(): GlassesBridge {
  let audioCallbacks: Array<(pcm: Uint8Array) => void> = [];
  let mediaStream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let scriptNode: ScriptProcessorNode | null = null;

  return {
    isReal: false,

    async init() {
      console.log('[MockBridge] Initialized (browser simulation mode)');
    },

    async createUI() {
      console.log('[MockBridge] UI created (simulated)');
      return true;
    },

    async updateSubtitle(text: string) {
      console.log('[MockBridge] Subtitle →', text.slice(0, 50));
      return true;
    },

    async startMic() {
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            sampleRate: 16000,
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
          },
        });

        audioContext = new AudioContext({ sampleRate: 16000 });
        const source = audioContext.createMediaStreamSource(mediaStream);

        // Use ScriptProcessorNode to capture PCM data
        // Buffer size: 4096 samples at 16kHz ≈ 256ms chunks
        scriptNode = audioContext.createScriptProcessor(4096, 1, 1);
        scriptNode.onaudioprocess = (e) => {
          const float32 = e.inputBuffer.getChannelData(0);
          // Convert Float32 to Int16 PCM
          const int16 = new Int16Array(float32.length);
          for (let i = 0; i < float32.length; i++) {
            const s = Math.max(-1, Math.min(1, float32[i]));
            int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          const pcmBytes = new Uint8Array(int16.buffer);
          audioCallbacks.forEach((cb) => cb(pcmBytes));
        };

        source.connect(scriptNode);
        scriptNode.connect(audioContext.destination);

        console.log('[MockBridge] Mic started (browser)');
        return true;
      } catch (err) {
        console.error('[MockBridge] Mic failed:', err);
        return false;
      }
    },

    async stopMic() {
      if (scriptNode) {
        scriptNode.disconnect();
        scriptNode = null;
      }
      if (audioContext) {
        await audioContext.close();
        audioContext = null;
      }
      if (mediaStream) {
        mediaStream.getTracks().forEach((t) => t.stop());
        mediaStream = null;
      }
      console.log('[MockBridge] Mic stopped');
      return true;
    },

    onAudioData(callback: (pcm: Uint8Array) => void) {
      audioCallbacks.push(callback);
      return () => {
        audioCallbacks = audioCallbacks.filter((cb) => cb !== callback);
      };
    },

    async shutdown() {
      await this.stopMic();
      console.log('[MockBridge] Shutdown');
    },
  };
}

// ---- Factory ----
export async function createBridge(): Promise<GlassesBridge> {
  const hasSDK = await tryLoadSDK();
  if (!hasSDK || !sdkModule) {
    const b = createMockBridge();
    await b.init();
    return b;
  }

  // Try to get the real bridge with a 3-second timeout.
  // Inside Even Hub WebView it resolves immediately; in a plain browser it hangs.
  const realBridgeInstance = await Promise.race([
    sdkModule.waitForEvenAppBridge().catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 3000)),
  ]);

  if (realBridgeInstance) {
    // We're inside the Even Hub WebView — use SDK bridge directly
    const bridge = realBridgeInstance as any;
    let audioUnsubscribe: (() => void) | null = null;

    const glassesBridge: GlassesBridge = {
      isReal: true,

      async init() { /* already resolved */ },

      async createUI() {
        if (!sdkModule) return false;
        try {
          const textContainer = new sdkModule.TextContainerProperty({
            xPosition: 10,
            yPosition: 180,
            width: 556,
            height: 100,
            borderWidth: 0,
            borderColor: 0,
            borderRadius: 3,
            paddingLength: 8,
            containerID: 1,
            containerName: 'subtitle',
            content: '字幕待機中…',
            isEventCapture: 1,
          });
          const container = new sdkModule.CreateStartUpPageContainer({
            containerTotalNum: 1,
            textObject: [textContainer],
          });
          const result = await bridge.createStartUpPageContainer(container);
          console.log('[RealBridge] createStartUpPageContainer result:', result);
          return result === 0;
        } catch (e) {
          console.error('[RealBridge] createUI error:', e);
          return false;
        }
      },

      async updateSubtitle(text: string) {
        try {
          const trimmed = text.slice(0, 2000);
          await bridge.textContainerUpgrade({
            containerID: 1,
            containerName: 'subtitle',
            contentOffset: 0,
            contentLength: trimmed.length,
            content: trimmed,
          });
          return true;
        } catch (e) {
          console.error('[RealBridge] updateSubtitle error:', e);
          return false;
        }
      },

      async startMic() {
        try {
          const result = await bridge.audioControl(true);
          console.log('[RealBridge] audioControl(true) result:', result);
          return result !== false;
        } catch (e) {
          console.error('[RealBridge] startMic error:', e);
          return false;
        }
      },

      async stopMic() {
        try { await bridge.audioControl(false); return true; }
        catch (e) { console.error('[RealBridge] stopMic error:', e); return false; }
      },

      onAudioData(callback: (pcm: Uint8Array) => void) {
        const unsub = bridge.onEvenHubEvent((event: any) => {
          if (event?.audioEvent?.audioPcm) callback(event.audioEvent.audioPcm);
          else if (event?.audioPcm) callback(event.audioPcm);
        });
        audioUnsubscribe = unsub;
        return unsub ?? (() => {});
      },

      async shutdown() {
        if (audioUnsubscribe) audioUnsubscribe();
        try { await bridge.audioControl(false); } catch {}
        try { await bridge.shutDownPageContainer(0); } catch {}
      },
    };

    return glassesBridge;
  }

  // Fallback: browser mock using MediaDevices API
  console.log('[Bridge] No real bridge — using browser mock');
  const b = createMockBridge();
  await b.init();
  return b;
}
