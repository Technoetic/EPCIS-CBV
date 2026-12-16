#!/usr/bin/env node
'use strict';

// Preserve v0.3 scripts and CommonJS consumers. All behavior lives in epcis.cjs.
const cli = require('./epcis.cjs');
if (require.main === module) {
  const args = process.argv.slice(2);
  cli.run(args[0] === 'epcis' ? args.slice(1) : args);
}
module.exports = cli;
