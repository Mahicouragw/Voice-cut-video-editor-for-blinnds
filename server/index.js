'use strict';
const { createApp } = require('./server');

const app = createApp({
  public: process.env.PUBLIC_MODE ? process.env.PUBLIC_MODE === 'true' : true,
  origin: process.env.ALLOWED_ORIGIN || 'https://mahicouragw.github.io',
  allowAndroid: process.env.ALLOW_ANDROID_APP ? process.env.ALLOW_ANDROID_APP === 'true' : true,
});

module.exports = app;
