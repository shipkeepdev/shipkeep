const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
const { join } = require('path');

module.exports = {
  output: {
    path: join(__dirname, 'dist'),
    clean: true,
    ...(process.env.NODE_ENV !== 'production' && {
      devtoolModuleFilenameTemplate: '[absolute-resource-path]',
    }),
  },
  plugins: [
    new NxAppWebpackPlugin({
      target: 'node',
      compiler: 'tsc',
      main: './src/main.ts',
      // Programs of their own, which load nothing of the application: the instance backup (ADR
      // 0026) and the rotation of the key-encryption key (SPEC section 9).
      additionalEntryPoints: [
        { entryName: 'backup', entryPath: './src/backup.ts' },
        { entryName: 'rotate-key', entryPath: './src/rotate-key.ts' },
      ],
      tsConfig: './tsconfig.app.json',
      optimization: false,
      outputHashing: 'none',
      // Embedded in the emails: read next to the bundle, as next to the source in a test.
      assets: [
        {
          input: './src/modules/identity/infrastructure/mail-images',
          glob: '*',
          output: './mail-images',
        },
      ],
      generatePackageJson: false,
      sourceMap: true,
    }),
  ],
};
