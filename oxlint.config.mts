import config from '@iobroker/ox-config';

export default {
    ...config,
    // files to exclude from linting
    ignorePatterns: [
        '.dev-server/',
        '.vscode/',
        'admin/',
        'build/',
        'test/',
        '*.test.js',
        '*.config.mts',
        '**/adapter-config.d.ts',
    ],
};
