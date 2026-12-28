import { useState, useRef } from 'react';
import socket from '../socket';

const env = import.meta.env || {};

// STUN only discovers public addresses. Peers behind mobile carrier CGNAT or
// symmetric NAT can only connect through a TURN relay, which is configured per
// deployment via VITE_TURN_URL / VITE_TURN_USERNAME / VITE_TURN_CREDENTIAL.
const buildIceServers = () => {
  const servers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
    { urls: 'stun:stun.services.mozilla.com' },
    { urls: 'stun:global.stun.twilio.com:3478' },
  ];

  if (env.VITE_TURN_URL) {
    servers.push({
      urls: env.VITE_TURN_URL,
      username: env.VITE_TURN_USERNAME,
      credential: env.VITE_TURN_CREDENTIAL,
    });
    return servers;
  }

  // No TURN credentials configured — keep the free relay so mobile users behind
  // carrier NAT can still connect instead of losing the relay entirely.
  servers.push(
    {
      urls: 'turn:openrelay.metered.ca:80',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: 'turn:openrelay.metered.ca:443',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: 'turn:openrelay.metered.ca:443?transport=tcp',
      username: 'openrelayproject',
      credential: 'openrelayproject',
    }
  );
  return servers;
};

const rtcConfig = {
  iceServers: buildIceServers(),
  iceCandidatePoolSize: 10,
};

export const useWebRTC = () => {
  const [isMicOn, setIsMicOn] = useState(true);
  const [isCameraOn, setIsCameraOn] = useState(true);
  const [isRemoteStreamReady, setIsRemoteStreamReady] = useState(false);
  const [needsAudioUnlock, setNeedsAudioUnlock] = useState(false);
  const [videoError, setVideoError] = useState('');

  const localVideoRef = useRef(null);
  const remoteVideoRef = useRef(null);
  const localStreamRef = useRef(null);
  const remoteStreamRef = useRef(null);
  const peerConnectionRef = useRef(null);
  const pendingIceCandidatesRef = useRef([]);

  // Promise cache — prevents double getUserMedia when startVideoMatching and
  // handleVideoMatched both call ensureLocalStream() concurrently.
  // Without this, two getUserMedia calls race and localStreamRef.current is null
  // when createPeerConnection() runs → no tracks added → both screens black.
  const streamAcquisitionPromiseRef = useRef(null);

  // ─── Stream Attachment ───────────────────────────────────────────────────────

  // A <video> element is the audio sink for the stream attached to it: `muted`
  // on the element silences the remote audio track as well, which is why the
  // stranger must never be played through a muted element. Autoplay policies can
  // still refuse audible playback without a fresh user gesture, so try unmuted
  // first and fall back to muted playback plus a one-tap unlock.
  const playRemoteElement = (element) => {
    if (!element) return;
    element.muted = false;
    element
      .play()
      .then(() => setNeedsAudioUnlock(false))
      .catch((error) => {
        if (error?.name !== 'NotAllowedError') {
          console.warn('[WebRTC] remote video play() rejected:', error);
          return;
        }
        // Audible autoplay blocked: keep the picture, ask for one tap for sound.
        console.warn('[WebRTC] audible autoplay blocked — waiting for a tap to unmute.');
        element.muted = true;
        setNeedsAudioUnlock(true);
        element.play?.().catch((mutedError) => {
          console.warn('[WebRTC] muted remote video play() rejected:', mutedError);
        });
      });
  };

  const playLocalElement = (element) => {
    if (!element) return;
    // Always muted: the local preview must never echo your own mic back at you.
    element.muted = true;
    element.play?.().catch((e) => console.warn('[WebRTC] local video play() rejected:', e));
  };

  // Retry via rAF until the video DOM ref is mounted, then set srcObject.
  // Handles the race where attach*Stream() is called before VideoChatRoom mounts.
  const attachStreamWhenReady = (videoRefHolder, stream, applyStream, retries = 40) => {
    if (!stream) return;
    const attempt = (remaining) => {
      if (videoRefHolder.current) {
        videoRefHolder.current.srcObject = stream;
        applyStream(videoRefHolder.current);
        return;
      }
      if (remaining <= 0) {
        console.warn('[WebRTC] attachStreamWhenReady: ref never mounted.');
        return;
      }
      requestAnimationFrame(() => attempt(remaining - 1));
    };
    attempt(retries);
  };

  const attachLocalStream = (stream = localStreamRef.current) => {
    if (!stream) return;
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = stream;
      playLocalElement(localVideoRef.current);
    } else {
      attachStreamWhenReady(localVideoRef, stream, playLocalElement);
    }
  };

  const attachRemoteStream = (stream = remoteStreamRef.current) => {
    if (!stream) return;
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = stream;
      playRemoteElement(remoteVideoRef.current);
    } else {
      attachStreamWhenReady(remoteVideoRef, stream, playRemoteElement);
    }
  };

  // Called from the "Tap to enable sound" button when the browser blocked
  // audible autoplay. Runs inside the user gesture, so unmuting is allowed.
  const enableRemoteAudio = () => {
    const element = remoteVideoRef.current;
    if (!element) return;
    element.muted = false;
    element.play?.().catch((error) => {
      console.warn('[WebRTC] enableRemoteAudio play() rejected:', error);
      element.muted = true;
      return;
    });
    setNeedsAudioUnlock(false);
  };

  // ─── Camera Acquisition ──────────────────────────────────────────────────────

  const ensureLocalStream = async () => {
    // Stream already acquired and alive — reuse it
    if (localStreamRef.current) {
      attachLocalStream(localStreamRef.current);
      return localStreamRef.current;
    }

    // *** KEY FIX: Promise cache ***
    // If another caller (e.g. handleVideoMatched) is already waiting for getUserMedia,
    // return the SAME promise instead of spawning a second getUserMedia call.
    // This prevents the race where localStreamRef.current is null when
    // createPeerConnection() runs and no tracks get added to the peer.
    if (streamAcquisitionPromiseRef.current) {
      console.log('[WebRTC] Camera acquisition already in progress — sharing promise.');
      return streamAcquisitionPromiseRef.current;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        'Camera and microphone are not supported in this browser or context. Ensure you are on HTTPS.'
      );
    }

    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };

    // Progressive video constraint fallback: HD → SD → unconstrained
    const videoConstraintProfiles = [
      {
        width: { ideal: 960, max: 1280 },
        height: { ideal: 540, max: 720 },
        frameRate: { ideal: 24, max: 30 },
        facingMode: 'user',
      },
      { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      true, // bare — any camera, any resolution
    ];

    const acquireStream = async () => {
      let stream = null;
      let lastError = null;

      for (const videoConstraint of videoConstraintProfiles) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: videoConstraint,
            audio: audioConstraints,
          });
          break;
        } catch (err) {
          console.warn('[WebRTC] getUserMedia failed, trying next constraint:', err.name);
          lastError = err;
        }
      }

      if (!stream) {
        const name = lastError?.name || '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          throw new Error('Camera/microphone access was denied. Please allow permissions and try again.');
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          throw new Error('No camera or microphone found on this device.');
        } else if (name === 'NotReadableError' || name === 'TrackStartError') {
          throw new Error('Your camera is already in use by another app. Close it and try again.');
        }
        throw new Error(lastError?.message || 'Unable to access camera.');
      }

      localStreamRef.current = stream;
      setIsMicOn(true);
      setIsCameraOn(true);
      attachLocalStream(stream);

      // Release promise cache — future calls will reuse localStreamRef directly
      streamAcquisitionPromiseRef.current = null;
      console.log('[WebRTC] ✅ Camera acquired successfully.');
      return stream;
    };

    // Cache the promise so concurrent callers share it
    streamAcquisitionPromiseRef.current = acquireStream();
    return streamAcquisitionPromiseRef.current;
  };

  // ─── Peer Connection ─────────────────────────────────────────────────────────

  const closePeerConnection = () => {
    if (peerConnectionRef.current) {
      peerConnectionRef.current.onicecandidate = null;
      peerConnectionRef.current.ontrack = null;
      peerConnectionRef.current.onconnectionstatechange = null;
      peerConnectionRef.current.close();
      peerConnectionRef.current = null;
    }
    setIsRemoteStreamReady(false);
    setNeedsAudioUnlock(false);
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }
    remoteStreamRef.current = null;
  };

  const stopLocalMedia = () => {
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    streamAcquisitionPromiseRef.current = null; // Cancel any pending acquisition
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
  };

  const cleanupVideoCall = ({ stopCamera = true } = {}) => {
    closePeerConnection();
    // Candidates belong to a single call, so a new call starts from a clean
    // buffer. This is deliberately NOT done in closePeerConnection: that also
    // runs when the peer is rebuilt inside a live call, and clearing there
    // discarded every candidate that arrived while the camera was starting.
    pendingIceCandidatesRef.current = [];
    if (stopCamera) stopLocalMedia();
    setVideoError('');
  };

  const createPeerConnection = (videoRoomId) => {
    closePeerConnection();
    const peer = new RTCPeerConnection(rtcConfig);
    peerConnectionRef.current = peer;

    const tracks = localStreamRef.current?.getTracks() ?? [];
    console.log(`[WebRTC] createPeerConnection — adding ${tracks.length} track(s) to peer.`);
    tracks.forEach((track) => {
      peer.addTrack(track, localStreamRef.current);
    });

    peer.onicecandidate = (event) => {
      if (event.candidate) {
        socket.emit('video_ice_candidate', {
          roomId: videoRoomId,
          candidate: event.candidate,
        });
      }
    };

    peer.ontrack = (event) => {
      // Not every browser fills event.streams (Safari and some Android WebViews
      // deliver tracks with an empty array), so fall back to building the remote
      // stream from the track itself instead of leaving the element black.
      let remoteStream = event.streams?.[0] || remoteStreamRef.current;
      if (!remoteStream) remoteStream = new MediaStream();
      if (!remoteStream.getTracks().some((track) => track.id === event.track.id)) {
        remoteStream.addTrack(event.track);
      }

      remoteStreamRef.current = remoteStream;
      attachRemoteStream(remoteStream);
      setIsRemoteStreamReady(remoteStream.getTracks().length > 0);
      console.log('[WebRTC] ✅ Remote stream received and attached.');
    };

    peer.onconnectionstatechange = () => {
      console.log(`[WebRTC] Connection state: ${peer.connectionState}`);
      if (['failed', 'disconnected'].includes(peer.connectionState)) {
        setVideoError('Video connection became unstable. Try Next to reconnect with someone new.');
      }
    };

    peer.oniceconnectionstatechange = () => {
      console.log(`[WebRTC] ICE state: ${peer.iceConnectionState}`);
    };

    return peer;
  };

  // ─── ICE Candidate Handling ──────────────────────────────────────────────────

  const addPendingIceCandidates = async (peer) => {
    if (!peer.remoteDescription) return;
    const candidates = pendingIceCandidatesRef.current;
    pendingIceCandidatesRef.current = [];
    for (const candidate of candidates) {
      try {
        await peer.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('[WebRTC] ICE candidate queued-add failed:', err);
      }
    }
  };

  const handleVideoOffer = async ({ offer }, currentRoomId) => {
    if (!currentRoomId) {
      throw new Error('Incoming video offer is missing its room id.');
    }

    await ensureLocalStream();

    // Reuse the peer connection opened when the match was announced instead of
    // rebuilding it. Rebuilding closes it, which used to discard the ICE
    // candidates that arrived while this side was still waiting for the camera,
    // so ICE had nothing to check and the call stalled at "connecting".
    let peer = peerConnectionRef.current;
    if (!peer || peer.signalingState === 'closed') {
      peer = createPeerConnection(currentRoomId);
    } else {
      const localStream = localStreamRef.current;
      const senders = peer.getSenders();
      localStream?.getTracks().forEach((track) => {
        const alreadySending = senders.some((sender) => sender.track?.id === track.id);
        if (!alreadySending) peer.addTrack(track, localStream);
      });
    }

    await peer.setRemoteDescription(new RTCSessionDescription(offer));
    await addPendingIceCandidates(peer);

    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    socket.emit('video_answer', { roomId: currentRoomId, answer });
  };

  const handleVideoAnswer = async ({ answer }) => {
    const peer = peerConnectionRef.current;
    if (!peer || peer.signalingState === 'closed') return;
    // An answer is only valid while we are still waiting for one.
    if (peer.signalingState !== 'have-local-offer') return;

    await peer.setRemoteDescription(new RTCSessionDescription(answer));
    await addPendingIceCandidates(peer);
  };

  const handleVideoIceCandidate = async ({ candidate }) => {
    const peer = peerConnectionRef.current;
    if (!candidate) return;
    if (!peer || !peer.remoteDescription) {
      pendingIceCandidatesRef.current.push(candidate);
      return;
    }
    try {
      await peer.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err) {
      console.warn('[WebRTC] Direct ICE candidate add failed:', err);
    }
  };

  // ─── Media Controls ───────────────────────────────────────────────────────────

  const toggleMic = () => {
    const audioTrack = localStreamRef.current?.getAudioTracks()[0];
    if (!audioTrack) return;
    audioTrack.enabled = !audioTrack.enabled;
    setIsMicOn(audioTrack.enabled);
  };

  const toggleCamera = () => {
    const videoTrack = localStreamRef.current?.getVideoTracks()[0];
    if (!videoTrack) return;
    videoTrack.enabled = !videoTrack.enabled;
    setIsCameraOn(videoTrack.enabled);
  };

  return {
    localVideoRef,
    remoteVideoRef,
    isMicOn,
    isCameraOn,
    isRemoteStreamReady,
    needsAudioUnlock,
    enableRemoteAudio,
    videoError,
    setVideoError,
    ensureLocalStream,
    createPeerConnection,
    cleanupVideoCall,
    attachLocalStream,
    attachRemoteStream,
    handleVideoOffer,
    handleVideoAnswer,
    handleVideoIceCandidate,
    toggleMic,
    toggleCamera,
  };
};
