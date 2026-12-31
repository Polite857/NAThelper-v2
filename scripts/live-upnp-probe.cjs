/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
const { UpnpManager } = require('../dist/core/upnp.js');
(async () => {
  const manager = new UpnpManager({}); const port = 45689; let mapped = false; let result = {};
  try {
    const r = await manager.mapPort('tcp', port); mapped = true;
    result.mapped = { friendlyName: r.gateway.friendlyName, externalIp: r.externalIp, externalPort: r.externalPort, serviceType: r.gateway.serviceType };
  } catch (e) { result.error = e.message; }
  finally {
    if (mapped) {
      try { await manager.deletePort('tcp', port); result.deleted = true; } catch (e) { result.deleteError = e.message; }
    }
  }
  console.log(JSON.stringify(result));
})();