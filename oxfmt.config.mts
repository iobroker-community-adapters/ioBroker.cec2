import config from '@iobroker/ox-config/oxfmt.config.mjs';

export default {
    ...config,
    ignorePatterns: [...config.ignorePatterns, '.dev-server/', '.vscode/', 'admin/', 'build/', 'test/', '*.test.js'],
};
