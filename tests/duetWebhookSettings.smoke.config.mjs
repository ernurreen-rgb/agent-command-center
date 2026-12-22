// Optional real-DOM interaction smoke, intentionally separate from the dependency-free Vitest suite.
export default { test: { environment: 'node', include: ['tests/duetWebhookSettings.smoke.ts'] } };
