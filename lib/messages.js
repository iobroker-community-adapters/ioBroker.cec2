'use strict';

/**
 * Commands other adapters, scripts and AI agents can send with sendTo. Names, parameters and answers follow the
 * family "tv" of the ioBroker shared commands: https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/sharedcommands.md
 */

const CEC = require('./cec-constants');
const protocol = require('./cec-protocol');
const { COMMANDS, HELP } = require('./help');

/** Physical address of the TV. */
const TV_ADDRESS = '0.0.0.0';

/** Time in ms to wait for a device to reach the new power state, callers should have their answer after 15 s. */
const POWER_TIMEOUT = 11000;

/** Time in ms between two requests of the power state. */
const POWER_POLL_INTERVAL = 1500;

/** Time in ms to wait for messages confirming a new input. Used twice, see setInput. */
const INPUT_TIMEOUT = 3000;

/** Time in ms a device has to refuse a message (CEC spec: 1 s). */
const ABORT_TIMEOUT = 1000;

/** Default and maximum time in seconds a key is held. The default is too short to repeat the key. */
const DEFAULT_KEY_SECONDS = 0.2;
const MAX_KEY_SECONDS = 10;

/** Key names of the shared commands that differ from the names in CEC.UserControlCode. */
const KEYS = {
    ok: CEC.UserControlCode.SELECT,
    back: CEC.UserControlCode.EXIT,
    home: CEC.UserControlCode.ROOT_MENU,
    menu: CEC.UserControlCode.SETUP_MENU,
};
for (const name of Object.keys(CEC.UserControlCode)) {
    if (name !== 'MAX' && name !== 'UNKNOWN') {
        KEYS[normalize(name)] = CEC.UserControlCode[name];
    }
}
for (let digit = 0; digit <= 9; digit += 1) {
    KEYS[digit] = CEC.UserControlCode[`NUMBER${digit}`];
}

/** Keys that are meant for the audio system, if there is one. */
const AUDIO_KEYS = [CEC.UserControlCode.VOLUME_UP, CEC.UserControlCode.VOLUME_DOWN, CEC.UserControlCode.MUTE];

/**
 * Parts of the adapters device object used here.
 *
 * @typedef MessageDevice
 * @type {object}
 * @property {string} name - name of device, last part of its ioBroker id
 * @property {number} logicalAddress - logical address, negative if unknown
 * @property {string} [physicalAddress] - physical address in dot notation
 * @property {boolean} [active] - device was seen since start
 * @property {number} [lastSeen] - time of last message
 */

/**
 * What the commands need from the adapter.
 *
 * @typedef MessageContext
 * @type {object}
 * @property {() => string} getNamespace - namespace of the adapter, i.e. cec2.0
 * @property {() => import('./cec-backend') | null} getCec - backend, null if not yet created
 * @property {() => Array<MessageDevice>} getDevices - all known devices
 * @property {() => Promise<Record<string, string>>} getDisplayNames - names given by the user, by device name
 * @property {import('./cec-backend').Timers} timers - timer functions
 */

/**
 * Error with a reason code of the shared commands.
 */
class CommandError extends Error {
    /**
     * @param {string} reason - reason code
     * @param {string} message - text for humans
     * @param {Array<string>} [candidates] - possible names
     */
    constructor(reason, message, candidates) {
        super(message);
        this.reason = reason;
        this.candidates = candidates;
    }
}

/**
 * Reduce a name to letters and digits, so "PlayStation 5" finds "PlayStation_5".
 *
 * @param {unknown} name - name to normalize
 * @returns {string} normalized name
 */
function normalize(name) {
    return String(name)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * True if device is the TV.
 *
 * @param {MessageDevice} device - device to check
 * @returns {boolean} true for the TV
 */
function isTv(device) {
    return device.logicalAddress === CEC.LogicalAddress.TV || device.physicalAddress === TV_ADDRESS;
}

/**
 * Get id of an input: TV, HDMI<port> for direct ports of the TV or the physical address.
 *
 * @param {string} address - physical address in dot notation
 * @returns {string} id
 */
function addressToInputId(address) {
    if (address === TV_ADDRESS) {
        return 'TV';
    }
    return address.endsWith('.0.0.0') ? `HDMI${Number.parseInt(address[0], 16)}` : address;
}

/**
 * Answers the messages sent to the adapter.
 */
class MessageHandler {
    /**
     * @param {MessageContext} context - access to the adapter
     */
    constructor(context) {
        this.context = context;
        /** @type {Record<string, (params: Record<string, any>) => Promise<object>>} */
        this.commands = {
            help: async () => ({ help: HELP, commands: COMMANDS }),
            getInputs: params => this.getInputs(params),
            setInput: params => this.setInput(params),
            power: params => this.power(params),
            remote: params => this.remote(params),
        };
    }

    /**
     * Run a command. Never rejects, errors are part of the answer.
     *
     * @param {string} command - name of command
     * @param {unknown} message - parameters
     * @returns {Promise<object>} answer
     */
    async handle(command, message) {
        try {
            if (!Object.hasOwn(this.commands, command)) {
                throw new CommandError('NOT_SUPPORTED', `Unknown command: ${command}`);
            }
            const params = message && typeof message === 'object' ? message : {};
            return await this.commands[command](params);
        } catch (e) {
            /** @type {{error: string, reason?: string, candidates?: Array<string>}} */
            const answer = { error: e.message };
            if (e.reason) {
                answer.reason = e.reason;
            }
            if (e.candidates) {
                answer.candidates = e.candidates;
            }
            return answer;
        }
    }

    /**
     * tv.getInputs: list the TV and all devices with known physical address.
     *
     * @param {Record<string, any>} params - device?
     * @returns {Promise<object>} answer
     */
    async getInputs(params) {
        const devices = await this._getNamedDevices();
        this._checkIsTv(devices, params.device);

        //old devices might still have the address of a port that is used by another device now -> take the latest.
        /** @type {Map<string, {device: MessageDevice, displayName: string}>} */
        const byAddress = new Map();
        for (const entry of devices) {
            const address = isTv(entry.device) ? TV_ADDRESS : entry.device.physicalAddress;
            if (!address || !protocol.isRoute(address)) {
                continue;
            }
            const other = byAddress.get(address)?.device;
            const isNewer =
                !other ||
                (!!entry.device.active === !!other.active
                    ? (entry.device.lastSeen || 0) > (other.lastSeen || 0)
                    : !!entry.device.active);
            if (isNewer) {
                byAddress.set(address, entry);
            }
        }
        const inputs = [...byAddress.keys()].sort().map(address => {
            const { device, displayName } = /** @type {{device: MessageDevice, displayName: string}} */ (
                byAddress.get(address)
            );
            return {
                id: addressToInputId(address),
                name: displayName,
                device: `${this.context.getNamespace()}.${device.name}`,
                physicalAddress: address,
                reachable: !!device.active,
            };
        });
        return { inputs };
    }

    /**
     * tv.setInput: switch TV to an input and wait for a confirmation on the bus.
     *
     * @param {Record<string, any>} params - input, device?
     * @returns {Promise<object>} answer
     */
    async setInput(params) {
        const devices = await this._getNamedDevices();
        this._checkIsTv(devices, params.device);
        const address = this._resolveInput(devices, params.input);
        const cec = this._getReadyCec();

        //TV or switches announce the new route or the device tells that it is the active source now.
        const routed = this._waitFor(
            cec,
            m =>
                (m.opcode === CEC.Opcode.ROUTING_CHANGE && m.data.to?.str === address) ||
                ((m.opcode === CEC.Opcode.SET_STREAM_PATH ||
                    m.opcode === CEC.Opcode.ROUTING_INFORMATION ||
                    m.opcode === CEC.Opcode.ACTIVE_SOURCE) &&
                    m.data.str === address),
            INPUT_TIMEOUT,
        );
        //Sent from our own logical address, see activeSource in stateDefinitions.
        await cec.transmit(CEC.LogicalAddress.BROADCAST, CEC.Opcode.ACTIVE_SOURCE, protocol.routeToArgs(address));
        if (await routed) {
            return { ok: true, input: address };
        }

        //nobody said anything, ask.
        let otherSource = '';
        const confirmed = this._waitFor(
            cec,
            m => {
                if (m.opcode !== CEC.Opcode.ACTIVE_SOURCE) {
                    return false;
                }
                otherSource = m.data.str || '';
                return otherSource === address;
            },
            INPUT_TIMEOUT,
        );
        await cec.transmit(CEC.LogicalAddress.BROADCAST, CEC.Opcode.REQUEST_ACTIVE_SOURCE);
        if (await confirmed) {
            return { ok: true, input: address };
        }
        if (otherSource) {
            throw new CommandError('TIMEOUT', `Input was not switched, ${otherSource} is still the active source`);
        }
        return { ok: true, pending: true, input: address };
    }

    /**
     * tv.power: switch device on or off and wait until it reports the new state.
     *
     * @param {Record<string, any>} params - on, device?
     * @returns {Promise<object>} answer
     */
    async power(params) {
        const on = params.on;
        if (typeof on !== 'boolean') {
            throw new CommandError('BAD_REQUEST', 'Parameter "on" must be true or false');
        }
        const target = this._resolveTarget(await this._getNamedDevices(), params.device);
        const cec = this._getReadyCec();

        const opcodes = on
            ? [CEC.Opcode.IMAGE_VIEW_ON, CEC.Opcode.TEXT_VIEW_ON, CEC.Opcode.USER_CONTROL_PRESSED]
            : [CEC.Opcode.STANDBY];
        const refused = this._waitForAbort(cec, target, opcodes);
        const end = Date.now() + POWER_TIMEOUT;
        await (on ? cec.powerOn(target) : cec.standby(target));

        const expected = on ? CEC.PowerStatus.ON : CEC.PowerStatus.STANDBY;
        while (Date.now() < end) {
            await this._sleep(POWER_POLL_INTERVAL);
            try {
                const status = await cec.request(
                    target,
                    CEC.Opcode.GIVE_DEVICE_POWER_STATUS,
                    [],
                    CEC.Opcode.REPORT_POWER_STATUS,
                );
                if (status.data.val === expected) {
                    return { ok: true, on };
                }
            } catch {
                //No answer. Some devices do not support this or are not reachable while switching.
            }
        }
        const abort = await refused;
        if (abort) {
            throw new CommandError('NOT_SUPPORTED', `Device refused ${abort.data.str}: ${abort.data.reasonStr}`);
        }
        return { ok: true, pending: true, on };
    }

    /**
     * tv.remote: press a key of the remote control.
     *
     * @param {Record<string, any>} params - key, device?, seconds?
     * @returns {Promise<object>} answer
     */
    async remote(params) {
        const name = normalize(params.key ?? '');
        if (!Object.hasOwn(KEYS, name)) {
            throw new CommandError('BAD_REQUEST', `Unknown key: ${params.key}`);
        }
        const key = KEYS[name];
        const seconds = Number(params.seconds ?? DEFAULT_KEY_SECONDS);
        if (!(seconds >= 0 && seconds <= MAX_KEY_SECONDS)) {
            throw new CommandError('BAD_REQUEST', `Parameter "seconds" must be between 0 and ${MAX_KEY_SECONDS}`);
        }

        const devices = await this._getNamedDevices();
        const useAudioSystem =
            !params.device &&
            AUDIO_KEYS.includes(key) &&
            devices.some(({ device }) => device.active && device.logicalAddress === CEC.LogicalAddress.AUDIOSYSTEM);
        const target = useAudioSystem ? CEC.LogicalAddress.AUDIOSYSTEM : this._resolveTarget(devices, params.device);
        const cec = this._getReadyCec();

        const refused = this._waitForAbort(cec, target, [CEC.Opcode.USER_CONTROL_PRESSED]);
        await cec.sendKeyPress(target, key, seconds * 1000);
        const abort = await refused;
        if (abort) {
            throw new CommandError('NOT_SUPPORTED', `Device refused key ${params.key}: ${abort.data.reasonStr}`);
        }
        return { ok: true };
    }

    /**
     * Get backend if it can send messages.
     *
     * @returns {import('./cec-backend')} backend
     */
    _getReadyCec() {
        const cec = this.context.getCec();
        if (!cec || !cec.ready) {
            throw new CommandError('NOT_CONNECTED', 'No connection to the CEC bus');
        }
        return cec;
    }

    /**
     * Get all real devices with the name the user gave them.
     *
     * @returns {Promise<Array<{device: MessageDevice, displayName: string}>>} devices
     */
    async _getNamedDevices() {
        const names = await this.context.getDisplayNames();
        return this.context
            .getDevices()
            .filter(device => device.name && device.name !== 'Global')
            .map(device => ({ device, displayName: names[device.name] || device.name }));
    }

    /**
     * Find device by name or id. Exact match wins over partial match.
     *
     * @param {Array<{device: MessageDevice, displayName: string}>} devices - all devices
     * @param {unknown} query - name to search for
     * @returns {MessageDevice} device
     */
    _findDevice(devices, query) {
        let text = String(query);
        if (text.startsWith(`${this.context.getNamespace()}.`)) {
            text = text.substring(this.context.getNamespace().length + 1);
        }
        const name = normalize(text);
        /** @type {(test: (candidate: string) => boolean) => Array<{device: MessageDevice, displayName: string}>} */
        const filter = test => devices.filter(d => test(normalize(d.device.name)) || test(normalize(d.displayName)));

        let found = name ? filter(candidate => candidate === name) : [];
        if (!found.length && name) {
            found = filter(candidate => candidate.includes(name));
        }
        if (!found.length) {
            throw new CommandError(
                'NOT_FOUND',
                `No device found for "${query}"`,
                devices.map(d => d.displayName),
            );
        }
        if (found.length > 1) {
            throw new CommandError(
                'AMBIGUOUS',
                `Several devices found for "${query}"`,
                found.map(d => d.displayName),
            );
        }
        return found[0].device;
    }

    /**
     * Get logical address for the device parameter, default is the TV.
     *
     * @param {Array<{device: MessageDevice, displayName: string}>} devices - all devices
     * @param {unknown} query - device parameter
     * @returns {number} logical address
     */
    _resolveTarget(devices, query) {
        if (query === undefined || query === null || query === '' || normalize(query) === 'tv') {
            return CEC.LogicalAddress.TV;
        }
        const device = this._findDevice(devices, query);
        if (isTv(device)) {
            //TV always has the same address, even if we did not see it yet.
            return CEC.LogicalAddress.TV;
        }
        if (!protocol.isValidLogicalAddress(device.logicalAddress)) {
            throw new CommandError('NOT_CONNECTED', `${device.name} was not seen on the CEC bus yet`);
        }
        return device.logicalAddress;
    }

    /**
     * Get physical address for the input parameter.
     *
     * @param {Array<{device: MessageDevice, displayName: string}>} devices - all devices
     * @param {unknown} input - id, name, port or physical address
     * @returns {string} physical address in dot notation
     */
    _resolveInput(devices, input) {
        const text = String(input ?? '').trim();
        if (!text) {
            throw new CommandError('BAD_REQUEST', 'Parameter "input" is missing');
        }
        if (protocol.isRoute(text)) {
            return text.toLowerCase();
        }
        const name = normalize(text);
        if (name === 'tv') {
            return TV_ADDRESS;
        }
        const port = Number(/^(?:hdmi)?(\d{1,2})$/u.exec(name)?.[1]);
        if (port >= 1 && port <= 15) {
            return `${port.toString(16)}.0.0.0`;
        }
        const device = this._findDevice(devices, text);
        if (isTv(device)) {
            return TV_ADDRESS;
        }
        if (!device.physicalAddress || !protocol.isRoute(device.physicalAddress)) {
            throw new CommandError('NOT_CONNECTED', `HDMI port of ${device.name} is not known yet`);
        }
        return device.physicalAddress;
    }

    /**
     * Inputs can only be listed and switched for the TV. Throws if device is something else.
     *
     * @param {Array<{device: MessageDevice, displayName: string}>} devices - all devices
     * @param {unknown} query - device parameter
     */
    _checkIsTv(devices, query) {
        if (this._resolveTarget(devices, query) !== CEC.LogicalAddress.TV) {
            throw new CommandError('NOT_SUPPORTED', 'Only the TV has inputs, omit the parameter "device"');
        }
    }

    /**
     * Wait for a message.
     *
     * @param {import('./cec-backend')} cec - backend
     * @param {(message: import('./cec-protocol').CecMessage) => boolean} test - true for the expected message
     * @param {number} timeout - time to wait in ms
     * @returns {Promise<import('./cec-protocol').CecMessage | undefined>} message or undefined on timeout
     */
    _waitFor(cec, test, timeout) {
        return new Promise(resolve => {
            /** @type {(message?: import('./cec-protocol').CecMessage) => void} */
            const finish = message => {
                this.context.timers.clearTimeout(timer);
                cec.removeListener('message', listener);
                resolve(message);
            };
            /** @type {(message: import('./cec-protocol').CecMessage) => void} */
            const listener = message => {
                if (test(message)) {
                    finish(message);
                }
            };
            const timer = this.context.timers.setTimeout(() => finish(), timeout);
            cec.on('message', listener);
        });
    }

    /**
     * Wait for a device to refuse one of the opcodes.
     *
     * @param {import('./cec-backend')} cec - backend
     * @param {number} target - logical address of the device
     * @param {Array<number>} opcodes - sent opcodes
     * @returns {Promise<import('./cec-protocol').CecMessage | undefined>} FEATURE_ABORT or undefined if not refused
     */
    _waitForAbort(cec, target, opcodes) {
        return this._waitFor(
            cec,
            m =>
                m.source === target &&
                m.opcode === CEC.Opcode.FEATURE_ABORT &&
                opcodes.includes(/** @type {number} */ (m.data.val)),
            ABORT_TIMEOUT,
        );
    }

    /**
     * Wait some time.
     *
     * @param {number} ms - time to wait
     * @returns {Promise<void>}
     */
    _sleep(ms) {
        return new Promise(resolve => this.context.timers.setTimeout(resolve, ms));
    }
}

module.exports = MessageHandler;
