#!/usr/bin/env node
/**
 * PingLedger CLI — thin consumer of @pingledger/core.
 * Full command surface lands in step 10; this is the scaffold entry point.
 */
import { coreInfo } from "@pingledger/core";

const info = coreInfo();
console.log(`${info.name} v${info.version} scaffolded — CLI commands arrive in step 10.`);