import { removeContainers, saveLogs, start } from './stack.mjs';

export default async function setup() {
  try {
    const { password, stop } = await start();
    process.env.E2E_ADMIN_PASSWORD = password;
    return stop;
  } catch (error) {
    saveLogs();
    removeContainers();
    throw error;
  }
}
