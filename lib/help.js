'use strict';

/**
 * Answer of the message `help`, see https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/adapterhelp.md
 */

/**
 * The commands lib/messages.js answers.
 * write = it changes something, standard = it follows the catalog of shared commands.
 *
 * @type {Array<{command: string, write: boolean, standard?: string}>}
 */
const COMMANDS = [
    { command: 'help', write: false },
    { command: 'getInputs', write: false, standard: 'tv.getInputs' },
    { command: 'setInput', write: true, standard: 'tv.setInput' },
    { command: 'power', write: true, standard: 'tv.power' },
    { command: 'remote', write: true, standard: 'tv.remote' },
];

const HELP = `ioBroker.cec2: controls the TV and the devices connected to it (players, consoles, receivers) over HDMI-CEC.
An agent can switch the TV to another input or device, switch devices on and off and press remote control keys.

Commands (sendTo cec2.0):
- getInputs {}: the TV and the devices known on its HDMI ports;
  answer {inputs: [{id, name, device, physicalAddress, reachable}]}; id = "TV", "HDMI1" ... for devices connected
  directly to the TV, else the physical address, e.g. "2.1.0.0" = port 1 of the receiver on HDMI port 2 of the TV;
  reachable = false: not seen since the start of the adapter, maybe switched off or unplugged.
  Ports with a device that does not support CEC are missing, setInput takes them anyway
- setInput {input}: switches the TV to input = an id or a name from getInputs, a port ("HDMI3" or 3) or a physical
  address; answer {ok: true, input: <physical address>}. Does not switch on the device itself, use power for that
- power {on, device?}: switches a device on (on = true) or off (on = false); device = a name from getInputs,
  default the TV; answer {ok: true, on}
- remote {key, device?, seconds?}: presses a key of the remote control on device (a name from getInputs, default the
  TV; volumeUp, volumeDown and mute go to the audio system by default, if there is one). key = up, down, left, right,
  ok, back, home, menu, play, pause, volumeUp, volumeDown, mute, channelUp, channelDown, 0-9 or a CEC name such as
  STOP, FAST_FORWARD, REWIND, INPUT_SELECT, F2_RED; seconds = how long the key is held (default 0.2, at most 10);
  answer {ok: true}: sent and not refused, CEC has no confirmation for keys
- help {}: this text; answer {help, commands}

setInput and power wait until the devices confirm. {ok: true, pending: true} = sent, but nobody confirmed it: many
devices do not report back, so it has probably worked. Errors: {error, reason}, reason = NOT_CONNECTED (no CEC
connection or the device was not seen yet), NOT_FOUND and AMBIGUOUS (with candidates: [names]), NOT_SUPPORTED (the
device refused), BAD_REQUEST or TIMEOUT (another device is still the active source).
The commands follow the shared catalog of sendTo commands (tv.getInputs, tv.setInput, tv.power, tv.remote).

States (cec2.0.*):
- <device>.state: power state, <device>.activeSource: the TV shows this device
- Global.active-source: physical address of the input the TV shows
- Global.volume: volume of the audio system (0 = muted), only if there is one
- Global.osdMessage: write a text of at most 13 characters to show it on the TV, not supported by all TVs
- Global.standbyAll: write true to switch off all devices

How to talk to the user:
- Use the names of the devices, not ids or addresses.
- Switch off or change the input only on the user's request, somebody may be watching.
- On pending say that the command was sent, but the device did not confirm it.`;

module.exports = { COMMANDS, HELP };
