'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const CEC = require('../lib/cec-constants');
const CecBackend = require('../lib/cec-backend');
const MessageHandler = require('../lib/messages');
const { COMMANDS, HELP } = require('../lib/help');

const timers = {
    // node timers instead of adapter timers, types differ
    setTimeout: (cb, ms) => /** @type {ioBroker.Timeout} */ (/** @type {unknown} */ (globalThis.setTimeout(cb, ms))),
    clearTimeout: t => globalThis.clearTimeout(/** @type {NodeJS.Timeout} */ (/** @type {unknown} */ (t))),
};

/**
 * Backend that records frames, tests answer with onSent.
 */
class FakeBackend extends CecBackend {
    constructor() {
        super({ timers, responseTimeout: 1000 });
        /** @type {Array<{target: number, opcode: number | string, args: number[]}>} */
        this.sent = [];
        this.isReady = true;
        /** @type {(target: number, opcode: number | string, args: number[]) => void} */
        this.onSent = () => {};
    }

    get ready() {
        return this.isReady;
    }

    /**
     * Record a frame and let the test answer to it.
     *
     * @param {number} target - destination
     * @param {number | string} opcode - opcode or on / standby
     * @param {number[]} args - operands
     */
    record(target, opcode, args) {
        this.sent.push({ target, opcode, args });
        globalThis.setTimeout(() => this.onSent(target, opcode, args), 10);
    }

    async _transmit(target, opcode, args) {
        this.record(target, opcode, args);
    }

    async _powerOn(target) {
        this.record(target, 'on', []);
    }

    async _standby(target) {
        this.record(target, 'standby', []);
    }
}

describe('messages', () => {
    /** @type {FakeBackend} */
    let cec;
    /** @type {sinon.SinonFakeTimers} */
    let clock;
    /** @type {MessageHandler} */
    let handler;
    /** @type {Array<import('../lib/messages').MessageDevice>} */
    let devices;

    /**
     * Run command to its end.
     *
     * @param {string} command - command
     * @param {unknown} [message] - parameters
     * @returns {Promise<any>} answer
     */
    async function run(command, message) {
        const answer = handler.handle(command, message);
        await clock.runAllAsync();
        return answer;
    }

    beforeEach(() => {
        clock = sinon.useFakeTimers();
        cec = new FakeBackend();
        devices = [
            { name: 'Global', logicalAddress: 15, active: true },
            { name: 'TV', logicalAddress: 0, physicalAddress: '0.0.0.0', active: true },
            { name: 'RX-V781', logicalAddress: 5, physicalAddress: '2.0.0.0', active: true },
            { name: 'PlayStation_5', logicalAddress: 4, physicalAddress: '2.1.0.0', active: true },
            { name: 'PlayStation_4', logicalAddress: -1, physicalAddress: '1.0.0.0', active: false },
        ];
        handler = new MessageHandler({
            getNamespace: () => 'cec2.0',
            getCec: () => cec,
            getDevices: () => devices,
            getDisplayNames: async () => ({ 'RX-V781': 'Receiver' }),
            timers,
        });
    });

    afterEach(() => {
        clock.restore();
    });

    describe('help', () => {
        it('lists exactly the commands that are answered', () => {
            expect(COMMANDS.map(c => c.command)).to.have.members(Object.keys(handler.commands));
        });

        it('describes every command in short lines', () => {
            for (const { command } of COMMANDS) {
                expect(HELP).to.include(`- ${command} {`);
            }
            for (const line of HELP.split('\n')) {
                expect(line.length, line).to.be.at.most(120);
            }
        });

        it('works without connection', async () => {
            cec.isReady = false;
            expect(await run('help', null)).to.deep.equal({ help: HELP, commands: COMMANDS });
        });

        it('answers unknown commands with an error', async () => {
            expect((await run('constructor')).reason).to.equal('NOT_SUPPORTED');
        });
    });

    describe('getInputs', () => {
        it('lists devices with port or address as id and the name of the user', async () => {
            const { inputs } = await run('getInputs');
            expect(inputs.map(i => [i.id, i.name, i.reachable])).to.deep.equal([
                ['TV', 'TV', true],
                ['HDMI1', 'PlayStation_4', false],
                ['HDMI2', 'Receiver', true],
                ['2.1.0.0', 'PlayStation_5', true],
            ]);
            expect(inputs[2].device).to.equal('cec2.0.RX-V781');
        });

        it('lists only the active device of a port', async () => {
            devices.push({ name: 'New', logicalAddress: 8, physicalAddress: '1.0.0.0', active: true });
            const { inputs } = await run('getInputs');
            expect(inputs.filter(i => i.id === 'HDMI1').map(i => i.name)).to.deep.equal(['New']);
        });
    });

    describe('setInput', () => {
        for (const [input, address] of [
            ['PlayStation 5', [0x21, 0x00]],
            ['receiver', [0x20, 0x00]],
            ['cec2.0.PlayStation_4', [0x10, 0x00]],
            ['HDMI 3', [0x30, 0x00]],
            [3, [0x30, 0x00]],
            ['2.1.0.0', [0x21, 0x00]],
            ['TV', [0x00, 0x00]],
        ]) {
            it(`switches to ${input}`, async () => {
                await run('setInput', { input });
                expect(cec.sent[0]).to.deep.equal({ target: 15, opcode: CEC.Opcode.ACTIVE_SOURCE, args: address });
            });
        }

        it('is confirmed by a routing change', async () => {
            cec.onSent = (_target, opcode) => {
                if (opcode === CEC.Opcode.ACTIVE_SOURCE) {
                    cec._received({
                        source: 0,
                        target: 15,
                        opcode: CEC.Opcode.ROUTING_CHANGE,
                        args: [0x10, 0x00, 0x21, 0x00],
                    });
                }
            };
            expect(await run('setInput', { input: 'PlayStation 5' })).to.deep.equal({ ok: true, input: '2.1.0.0' });
            expect(cec.sent).to.have.length(1);
            expect(cec.listenerCount('message')).to.equal(0);
        });

        it('asks for the active source and reports if it is another one', async () => {
            let active = [0x21, 0x00];
            cec.onSent = (_target, opcode) => {
                if (opcode === CEC.Opcode.REQUEST_ACTIVE_SOURCE) {
                    cec._received({ source: 4, target: 15, opcode: CEC.Opcode.ACTIVE_SOURCE, args: active });
                }
            };
            expect(await run('setInput', { input: 'PlayStation 5' })).to.deep.equal({ ok: true, input: '2.1.0.0' });
            active = [0x10, 0x00];
            expect((await run('setInput', { input: 'PlayStation 5' })).reason).to.equal('TIMEOUT');
        });

        it('is pending if nobody answers', async () => {
            expect(await run('setInput', { input: 3 })).to.deep.equal({ ok: true, pending: true, input: '3.0.0.0' });
        });

        it('reports unknown, ambiguous and missing inputs', async () => {
            expect((await run('setInput', { input: 'Xbox' })).reason).to.equal('NOT_FOUND');
            const ambiguous = await run('setInput', { input: 'playstation' });
            expect(ambiguous.reason).to.equal('AMBIGUOUS');
            expect(ambiguous.candidates).to.deep.equal(['PlayStation_5', 'PlayStation_4']);
            expect((await run('setInput', {})).reason).to.equal('BAD_REQUEST');
            expect((await run('setInput', { input: 1, device: 'Receiver' })).reason).to.equal('NOT_SUPPORTED');
            expect(cec.sent).to.be.empty;
        });

        it('reports missing connection', async () => {
            cec.isReady = false;
            expect((await run('setInput', { input: 1 })).reason).to.equal('NOT_CONNECTED');
        });
    });

    describe('power', () => {
        it('waits until the TV is on', async () => {
            const states = [CEC.PowerStatus.STANDBY, CEC.PowerStatus.IN_TRANSITION_STANDBY_TO_ON, CEC.PowerStatus.ON];
            cec.onSent = (target, opcode) => {
                if (opcode === CEC.Opcode.GIVE_DEVICE_POWER_STATUS) {
                    cec._received({
                        source: target,
                        target: 4,
                        opcode: CEC.Opcode.REPORT_POWER_STATUS,
                        args: [/** @type {number} */ (states.shift())],
                    });
                }
            };
            expect(await run('power', { on: true })).to.deep.equal({ ok: true, on: true });
            expect(cec.sent[0]).to.deep.equal({ target: 0, opcode: 'on', args: [] });
            expect(states).to.be.empty;
        });

        it('is pending within 15 s if device does not answer', async () => {
            const answer = await run('power', { on: false, device: 'PlayStation 5' });
            expect(answer).to.deep.equal({ ok: true, pending: true, on: false });
            expect(cec.sent[0]).to.deep.equal({ target: 4, opcode: 'standby', args: [] });
            expect(Date.now()).to.be.below(15000);
        });

        it('reports refusal', async () => {
            cec.onSent = (target, opcode) => {
                if (opcode === 'standby') {
                    cec._received({
                        source: target,
                        target: 4,
                        opcode: CEC.Opcode.FEATURE_ABORT,
                        args: [CEC.Opcode.STANDBY, CEC.AbortReason.REFUSED],
                    });
                }
            };
            expect((await run('power', { on: false })).reason).to.equal('NOT_SUPPORTED');
        });

        it('needs a boolean and a device that was seen', async () => {
            expect((await run('power', {})).reason).to.equal('BAD_REQUEST');
            expect((await run('power', { on: true, device: 'PlayStation 4' })).reason).to.equal('NOT_CONNECTED');
            expect(cec.sent).to.be.empty;
        });
    });

    describe('remote', () => {
        for (const [key, code, target] of [
            ['ok', CEC.UserControlCode.SELECT, 0],
            ['channelUp', CEC.UserControlCode.CHANNEL_UP, 0],
            [0, CEC.UserControlCode.NUMBER0, 0],
            ['F2_RED', CEC.UserControlCode.F2_RED, 0],
            ['volumeUp', CEC.UserControlCode.VOLUME_UP, 5],
        ]) {
            it(`presses ${key} once`, async () => {
                expect(await run('remote', { key })).to.deep.equal({ ok: true });
                expect(cec.sent).to.deep.equal([
                    { target, opcode: CEC.Opcode.USER_CONTROL_PRESSED, args: [code] },
                    { target, opcode: CEC.Opcode.USER_CONTROL_RELEASE, args: [] },
                ]);
            });
        }

        it('knows all keys of the shared commands', async () => {
            const keys =
                'up down left right ok back home menu play pause volumeUp volumeDown mute channelUp channelDown';
            for (const key of [...keys.split(' '), ...'0123456789']) {
                expect(await run('remote', { key }), key).to.deep.equal({ ok: true });
            }
        });

        it('sends volume to the named device or the TV without audio system', async () => {
            await run('remote', { key: 'mute', device: 'TV' });
            expect(cec.sent[0].target).to.equal(0);
            devices = devices.filter(d => d.logicalAddress !== 5);
            await run('remote', { key: 'mute' });
            expect(cec.sent[2].target).to.equal(0);
        });

        it('reports refusal and unknown keys', async () => {
            cec.onSent = (target, opcode) => {
                if (opcode === CEC.Opcode.USER_CONTROL_PRESSED) {
                    cec._received({
                        source: target,
                        target: 4,
                        opcode: CEC.Opcode.FEATURE_ABORT,
                        args: [CEC.Opcode.USER_CONTROL_PRESSED, CEC.AbortReason.UNRECOGNIZED_OPCODE],
                    });
                }
            };
            expect((await run('remote', { key: 'up' })).reason).to.equal('NOT_SUPPORTED');
            expect((await run('remote', { key: 'nope' })).reason).to.equal('BAD_REQUEST');
            expect((await run('remote', { key: 'up', seconds: 60 })).reason).to.equal('BAD_REQUEST');
        });
    });
});
