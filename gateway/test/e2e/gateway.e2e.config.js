// Gateway registry for the live e2e run (test/e2e/run.js). One downstream: the stateless fixture
// server started by the same run. The URL comes from the environment the runner sets.
export default {
  servers: [
    {
      id: 'fixture',
      title: 'Fixture',
      description: 'Stateless fixture server started by the e2e run.',
      transport: { type: 'http', url: process.env.GATEWAY_E2E_DOWNSTREAM_URL },
    },
  ],
};
