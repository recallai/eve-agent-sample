export interface PlaybackReport {
  reason: "interrupted" | "silence" | "no_audio" | "time_limit";
  heardAudio: boolean;
  contextState: string;
  audioPaused?: boolean;
  audioTrackState?: "live" | "ended" | "missing";
  audioTrackMuted?: boolean;
  peerState?: "new" | "connecting" | "connected" | "disconnected" | "failed" | "closed";
  audioPacketsReceived?: number;
  audioBytesReceived?: number;
  audioEnergyReceived?: number;
}

/** Public control state only: no provider keys, SDP, or retrieved company context. */
export interface LiveStatus {
  phase: "listening" | "working" | "ready" | "speaking" | "closed";
  revision: number;
  seconds: number;
  finalized: boolean;
  message: string;
}
