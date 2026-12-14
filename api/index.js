'use strict';
// Vercel serverless entry. The whole OverClaw app is one function.
// DEMO_MODE is forced on: this entry only ever serves the fictional sample company.
process.env.DEMO_MODE = 'true';
module.exports = require('../index.js');
