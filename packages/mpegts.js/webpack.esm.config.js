const path = require('path');
const baseConfig = require('./webpack.config.js');

module.exports = {
    ...baseConfig,
    name: 'esm',
    experiments: {
        outputModule: true
    },
    output: {
        filename: 'mpegts.mjs',
        path: path.resolve(__dirname, 'dist'),
        library: {
            type: 'module'
        },
        module: true,
        chunkFormat: 'module',
        globalObject: 'globalThis'
    },
    devServer: undefined
};
