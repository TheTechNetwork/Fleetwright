#!/usr/bin/env node
// contract/v1.json and contract/v2.json are valid OpenAPI, every schema in
// them compiles, and the changelog names the version each says it is.
//
//   npm run contract
//
// The fixtures are checked against it by scripts/check-fixtures.mjs, and the
// relay's own answers by test/contract.test.js.

import { readFileSync } from 'node:fs';
import { Validator } from '@seriousme/openapi-schema-validator';
import { CONTRACT_PATH, CONTRACT_V2_PATH, contractValidators, loadContract } from './contract.mjs';

const changelog = readFileSync(new URL('../contract/CHANGELOG.md', import.meta.url), 'utf8');

for (const path of [CONTRACT_PATH, CONTRACT_V2_PATH]) {
  const name = path.pathname.split('/').slice(-2).join('/');
  const contract = loadContract(path);
  const result = await new Validator().validate(contract);
  if (!result.valid) {
    console.error(`${name} is not valid OpenAPI:`);
    console.error(JSON.stringify(result.errors, null, 2));
    process.exit(1);
  }

  // Every operation's request and reply schemas resolve, and so does the binding's.
  const validators = contractValidators(contract);
  if (contract['x-bindings']) void validators.binding;
  for (const [route, ops] of Object.entries(contract.paths)) {
    for (const [method, op] of Object.entries(/** @type {Record<string, any>} */ (ops))) {
      if (op.requestBody) validators.request(route, method);
      for (const status of Object.keys(op.responses)) {
        if (op.responses[status].$ref || op.responses[status].content?.['application/json']?.schema?.$ref) validators.reply(route, method, Number(status));
      }
    }
  }

  if (!changelog.includes(`## ${contract.info.version}`)) {
    console.error(`contract/CHANGELOG.md has no entry for ${contract.info.version}, the version ${name} says it is.`);
    process.exit(1);
  }
  console.log(`${name}: OpenAPI ${contract.openapi}, contract ${contract.info.version}, valid.`);
}
