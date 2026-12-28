import React from 'react';
import { LoaderCircle } from 'lucide-react';

// The remote <video> must NOT be muted. The element is the audio sink for the
// MediaStream attached to it, so `muted` here silences the stranger's audio track
// too and leaves both users hearing nothing. The local preview is the one that
// stays muted (see LocalVideoPIP) so you do not hear your own mic echoed back.
//
// Browsers can still refuse audible autoplay without a fresh user gesture, so
// when play() is blocked the element falls back to muted playback (video keeps
// showing) and exposes a one-tap "enable sound" button instead of going black.
//
// Callback ref (not useEffect): ensures attachRemoteStream is called only after
// the DOM element is mounted, eliminating the race condition.
export const RemoteVideoFeed = ({
  remoteVideoRef,
  isRemoteStreamReady,
  attachRemoteStream,
  needsAudioUnlock,
  onEnableAudio,
}) => {
  // Callback ref: fires when the <video> node is inserted into the DOM tree.
  const setVideoRef = (node) => {
    remoteVideoRef.current = node;
    if (node) {
      attachRemoteStream?.();
    }
  };

  return (
    <div className="relative min-h-[300px] overflow-hidden rounded-3xl border border-slate-800 bg-slate-950 shadow-xl flex items-center justify-center">
      <video
        ref={setVideoRef}
        autoPlay
        playsInline
        className="h-full w-full object-cover"
      />
      {!isRemoteStreamReady && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/90 text-white p-4 text-center">
          <LoaderCircle className="mb-3 animate-spin text-cyan-400" size={32} />
          <p className="text-sm font-bold">Connecting video feed...</p>
          <p className="text-xs text-slate-400 mt-1 max-w-xs">Establishing encrypted WebRTC connection.</p>
        </div>
      )}
      {needsAudioUnlock && (
        <button
          type="button"
          onClick={onEnableAudio}
          className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full bg-cyan-500 px-4 py-2 text-xs font-bold text-white shadow-lg shadow-cyan-500/30 transition-colors hover:bg-cyan-600"
        >
          Tap to enable sound
        </button>
      )}
      <div className="absolute left-3 top-3 rounded-full border border-white/10 bg-black/50 px-3 py-1 text-[11px] font-semibold text-white backdrop-blur-md">
        Stranger
      </div>
    </div>
  );
};
