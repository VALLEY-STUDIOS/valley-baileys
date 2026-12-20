/**
 * addon: typing-indicator
 *
 * Manual/standalone typing & recording presence control, for use without
 * the auto-reply system's built-in simulateTyping option.
 */
/**
 * Create a typing indicator controller wired to your socket's sendPresenceUpdate.
 * @example
 * const typing = createTypingIndicator((jid, presence) => sock.sendPresenceUpdate(presence, jid))
 * await typing.simulateTyping(jid, 2000, () => sock.sendMessage(jid, { text: 'Hi!' }))
 */
export const createTypingIndicator = (sendPresence) => {
    const timers = new Map();
    const clearTimer = (jid) => {
        const t = timers.get(jid);
        if (t) {
            clearTimeout(t);
            timers.delete(jid);
        }
    };
    const startPresence = async (jid, presence, opts) => {
        clearTimer(jid);
        await sendPresence(jid, presence);
        if (opts?.duration) {
            const timer = setTimeout(() => {
                timers.delete(jid);
                void sendPresence(jid, 'paused');
            }, opts.duration);
            timers.set(jid, timer);
        }
    };
    const stopTyping = async (jid) => {
        clearTimer(jid);
        await sendPresence(jid, 'paused');
    };
    return {
        simulateTyping: async (jid, duration, andThen) => {
            await startPresence(jid, 'composing', { duration });
            await new Promise(resolve => setTimeout(resolve, duration));
            return andThen();
        },
        startTyping: (jid, opts) => startPresence(jid, 'composing', opts),
        stopTyping,
        startRecording: (jid, opts) => startPresence(jid, 'recording', opts),
        stopAll: async () => {
            const jids = [...timers.keys()];
            for (const jid of jids) {
                clearTimer(jid);
            }
            await Promise.all(jids.map(jid => sendPresence(jid, 'paused')));
        }
    };
};
//# sourceMappingURL=typing-indicator.js.map