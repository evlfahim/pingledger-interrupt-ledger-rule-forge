/**
 * MV3 background service worker — capture adapter arrives in step 14.
 * Scaffold only: logs that the bundled core loaded.
 */
import { coreInfo } from "@pingledger/core";

const info = coreInfo();
console.log(`PingLedger ext scaffold loaded: ${info.name} v${info.version}`);