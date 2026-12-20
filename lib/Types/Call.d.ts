export type WACallUpdateType = 'offer' | 'ringing' | 'preaccept' | 'transport' | 'relaylatency' | 'timeout' | 'reject' | 'accept' | 'terminate';
export type WAInitiateCallOptions = {
    isVideo?: boolean;
};
export type WAInitiateCallResult = {
    callId: string;
    to: string;
    isVideo: boolean;
};
export type WACallEvent = {
    chatId: string;
    from: string;
    callerPn?: string;
    isGroup?: boolean;
    groupJid?: string;
    id: string;
    date: Date;
    isVideo?: boolean;
    status: WACallUpdateType;
    offline: boolean;
    latencyMs?: number;
};
//# sourceMappingURL=Call.d.ts.map

/** 16 kHz mono frame codec used by the media pipeline (960 samples per 60 ms frame). */
export type CallAudioCodec = {
    name: string;
    encode(samples: Int16Array): Buffer;
    decode(payload: Buffer): Int16Array;
};
export type CallState = 'ringing' | 'offering' | 'connecting' | 'connected' | 'ended';
export type CallSessionEvents = {
    state: {
        callId: string;
        state: CallState;
        previous: CallState;
    };
    offer: unknown;
    accept: unknown;
    transport: unknown;
    audio: {
        callId: string;
        samples: Int16Array;
        header: unknown;
    };
    mute: {
        callId: string;
        muteState?: string;
    };
    ended: {
        callId: string;
        reason?: string;
    };
};
export type ConnectCallMediaOptions = {
    /** participant id used to derive the E2E keys (usually the account LID) */
    selfId?: string;
    codec?: CallAudioCodec;
    ssrc?: number;
    callKey?: Buffer;
};
export type CallSession = {
    readonly callId: string;
    readonly peerJid: string;
    readonly callCreator: string;
    readonly state: CallState;
    readonly video: boolean;
    readonly muted: boolean;
    accept(options?: {
        audioRates?: number[];
    }): Promise<void>;
    reject(reason?: string): Promise<void>;
    terminate(reason?: string): Promise<void>;
    setMuted(muted: boolean): Promise<void>;
    connectMedia(options?: ConnectCallMediaOptions): Promise<void>;
    pushAudio(frame: Int16Array): void;
    setAudioSource(source: (() => Int16Array | null) | null): void;
    on<T extends keyof CallSessionEvents>(event: T, listener: (payload: CallSessionEvents[T]) => void): void;
    end(reason?: string): Promise<void>;
};
export type GroupCallParticipant = {
    jid: string;
    state?: 'connected' | 'ringing' | 'left' | string;
    devices: {
        jid: string;
        pid?: number;
    }[];
};
export type GroupCallEvents = {
    state: CallSessionEvents['state'];
    offer: {
        callId: string;
        callCreator: string;
        requestId?: string;
        update: unknown;
    };
    accept: {
        callId: string;
    };
    update: {
        callId: string;
        update: unknown;
    };
    epoch: {
        callId: string;
        transactionId: number;
    };
    'participant-joined': {
        callId: string;
        deviceJid: string;
        pid?: number;
    };
    'participant-left': {
        callId: string;
        deviceJid: string;
        pid?: number;
    };
    audio: {
        callId: string;
        deviceJid: string;
        userJid?: string;
        participantId: string;
        pid?: number;
        samples: Int16Array;
        header: unknown;
    };
    mute: CallSessionEvents['mute'];
    ended: CallSessionEvents['ended'];
};
export type GroupCallSession = {
    readonly callId: string;
    readonly callCreator: string;
    readonly groupJid?: string;
    readonly state: CallState;
    readonly participants: GroupCallParticipant[];
    readonly connectedParticipants: GroupCallParticipant[];
    readonly participantCount: number;
    readonly video: boolean;
    sendInitialOffer(options: {
        participants: GroupCallParticipant[];
        groupJid?: string;
        video?: boolean;
    }): Promise<void>;
    invite(options: {
        to: string;
        targetDevices: string[];
        participants?: GroupCallParticipant[];
        video?: boolean;
    }): Promise<void>;
    acceptInvite(requestId: string): Promise<void>;
    connectMedia(options?: {
        codec?: CallAudioCodec;
    }): Promise<unknown>;
    pushAudio(frame: Int16Array): void;
    setAudioSource(source: (() => Int16Array | null) | null): void;
    setMuted(muted: boolean): Promise<void>;
    distributeEpoch(): Promise<void>;
    leave(reason?: string): Promise<void>;
    reject(reason?: string): Promise<void>;
    on<T extends keyof GroupCallEvents>(event: T, listener: (payload: GroupCallEvents[T]) => void): void;
    end(reason?: string): Promise<void>;
};
export type StartCallOptions = {
    peerJid: string;
    deviceJids?: string[];
    /** 32-byte call key; generated when omitted */
    callKey?: Buffer;
    video?: boolean;
    encryptCallKey?: (deviceJids: string[], callKey: Buffer) => Promise<{
        jid?: string;
        ciphertext: Buffer;
        encType: string;
    }[]>;
};
export type StartGroupCallOptions = {
    participants: GroupCallParticipant[];
    groupJid?: string;
    video?: boolean;
    callId?: string;
    /** when given, media opens as soon as the relay and the first key epoch arrive */
    codec?: CallAudioCodec;
};
export type CallManager = {
    sessions: Map<string, CallSession>;
    groupSessions: Map<string, GroupCallSession>;
    handleNode(node: unknown): Promise<CallSession | GroupCallSession | null>;
    startCall(options: StartCallOptions): Promise<CallSession>;
    startGroupCall(options: StartGroupCallOptions): Promise<GroupCallSession>;
    get(callId: string): CallSession | GroupCallSession | undefined;
};
