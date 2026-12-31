/* SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 NAThelper contributors
 */
const { UpnpManager } = require('../dist/core/upnp.js');
(async () => {
  const manager = new UpnpManager({});
  try { const gw = await manager.ensureGateway(); console.log(JSON.stringify({ ok: true, friendlyName: gw.friendlyName, serviceType: gw.serviceType, controlUrl: gw.controlUrl })); }
  catch (e) { console.log(JSON.stringify({ ok: false, error: e.message })); }
})();