import { loadMockErpConfig } from "../config.js";
import { closeServer } from "../lib/lifecycle.js";
import { createMockErp } from "./app.js";

const config = loadMockErpConfig();
const erp = createMockErp({ token: config.ERP_TOKEN, adminToken: config.ERP_ADMIN_TOKEN });
const server = erp.app.listen(config.PORT, config.HOST, (err) => {
  if (err) throw err;
  console.log(JSON.stringify({ msg: "mock ERP listening", port: config.PORT }));
});
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    erp.releaseHanging();
    void closeServer(server).then(() => process.exit(0));
  });
