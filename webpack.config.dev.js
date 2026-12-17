const { merge } = require('webpack-merge');
const common = require('./webpack.common.js');
const HtmlWebpackPlugin = require('html-webpack-plugin');

// NO_RELOAD=1 npm run dev  -> kein Live-Reload/HMR: für lange Importe, die ein Neuladen der
// Seite nicht überleben würden. Codeänderungen dann mit F5 laden.
const noReload = process.env.NO_RELOAD === '1';

module.exports = merge(common, {
  mode: 'development',
  devtool: 'inline-source-map',
  plugins: [
    new HtmlWebpackPlugin({
      template: './index.html',
    }),
  ],
  devServer: {
    host: '0.0.0.0',
    liveReload: !noReload,
    hot: !noReload,
    open: true,
    // Statische Dateien aus dem Projektordner ausliefern, aber NICHT auf Änderungen von
    // Datenbank, Backups, Bildern usw. mit Live-Reload reagieren: Jedes gespeicherte Rezept
    // ändert data/recipes.db und würde sonst die Seite neu laden (und laufende Imports abbrechen).
    static: {
      directory: './',
      watch: {
        ignored: [
          '**/node_modules/**',
          '**/.git/**',
          '**/data/**',
          '**/DB-Backup/**',
          '**/API-Keys/**',
          '**/Bilder/**',
          '**/_to_delete/**',
          '**/.idea/**',
          '**/.claude/**',
          '**/*.db',
          '**/*.db-wal',
          '**/*.db-shm',
          '**/*.md',
          '**/package-lock.json',
          '**/doc/**',
          '**/dist/**',
        ],
      },
    },
    proxy: [
      {
        context: ['/api'],
        target: 'http://localhost:3000',
      },
    ],
  },
});
