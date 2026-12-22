export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.SUPERVISOR !== '0') (await import('./supervisor')).start();
}
