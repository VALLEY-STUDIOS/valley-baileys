/**
 * addon: read-receipt-controller
 *
 * Centralized programmatic control over read receipts (blue ticks):
 * global enable/disable, an artificial reaction-time delay, and a
 * per-JID exclusion list.
 */
/**
 * @example
 * const readReceipts = createReadReceiptController(
 *     (jid, participant, ids) => sock.readMessages([{ remoteJid: jid, id: ids[0] }]),
 *     { enabled: true, readDelay: 1000, excludeJids: ['blocked@s.whatsapp.net'] }
 * )
 * await readReceipts.markRead(jid, participant, ['messageId123'])
 */
export const createReadReceiptController = (markReadFn, initialConfig) => {
    const config = {
        enabled: initialConfig?.enabled ?? true,
        readDelay: initialConfig?.readDelay ?? 0,
        excludeJids: initialConfig?.excludeJids ?? []
    };
    const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const forceMarkRead = async (jid, participant, messageIds) => {
        await markReadFn(jid, participant, messageIds);
    };
    const markRead = async (jid, participant, messageIds) => {
        if (!config.enabled)
            return;
        if (config.excludeJids.includes(jid))
            return;
        if (config.readDelay > 0)
            await delay(config.readDelay);
        await markReadFn(jid, participant, messageIds);
    };
    return {
        markRead,
        forceMarkRead,
        disable: () => {
            config.enabled = false;
        },
        enable: () => {
            config.enabled = true;
        },
        setConfig: patch => {
            Object.assign(config, patch);
        },
        getConfig: () => ({ ...config })
    };
};
//# sourceMappingURL=read-receipt-controller.js.map