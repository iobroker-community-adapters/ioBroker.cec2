import config from '@iobroker/ox-config';

export default {
    ...config,
    // files to exclude from linting
    ignorePatterns: [
        ...config.ignorePatterns,
        '/admin/',
        '/test/',
        '/*.config.*',
        '/*.test.js',
        '**/adapter-config.d.ts',
    ],
};
