import { generateUnique } from 'testkit/utils';
import { psql } from '@hive/postgres';
import { OrganizationInvitationTask } from '@hive/workflows/tasks/organization-invitation';
import { pollFor } from '../../testkit/flow';
import { getMailkubeSendRequests, mockMailkubeSend } from '../../testkit/mock-server';
import { initSeed } from '../../testkit/seed';

// The local-services mode runs no `workflows_mailkube` service.
describe.skipIf(process.env.RUN_AGAINST_LOCAL_SERVICES === '1')('mailkube email provider', () => {
  const organizationName = 'Mailkube Test Org';
  const link = 'https://app.example.com/join/mailkube-test';

  let connection: Awaited<ReturnType<ReturnType<typeof initSeed>['createDbConnection']>>;

  beforeAll(async () => {
    connection = await initSeed().createDbConnection();
    // The service creates its schema when it starts.
    await pollFor(() =>
      connection.pool.exists(psql`
        SELECT 1 FROM "information_schema"."schemata"
        WHERE "schema_name" = 'graphile_worker_mailkube'
      `),
    );
  });

  afterAll(async () => {
    await connection[Symbol.asyncDispose]();
  });

  /** Enqueues an invitation for `email` into the schema of the workflows service on mailkube. */
  async function enqueueInvitation(email: string) {
    const input = OrganizationInvitationTask.schema.parse({
      organizationId: generateUnique(),
      organizationName,
      code: generateUnique(),
      email,
      link,
    });
    const jobId = await connection.pool.oneFirst(psql`
      SELECT (graphile_worker_mailkube.add_job(
        ${OrganizationInvitationTask.name},
        ${JSON.stringify({ input })}::json,
        max_attempts := ${OrganizationInvitationTask.maxAttempts ?? null}
      )).id
    `);

    // graphile-worker deletes a job once it completes.
    return async () =>
      !(await connection.pool.exists(psql`
        SELECT 1 FROM "graphile_worker_mailkube"."jobs"
        WHERE "id" = ${String(jobId)}
      `));
  }

  function parseBody(request: { body: unknown }): Record<string, unknown> {
    const body = request.body as { json?: unknown; string?: string };
    const json = body.json ?? body.string;
    return typeof json === 'string' ? JSON.parse(json) : (json as Record<string, unknown>);
  }

  test.concurrent('sends the invitation through the Mailkube API', async () => {
    const to = `${generateUnique()}@example.com`;
    await mockMailkubeSend(to, [
      { statusCode: 200, body: { id: `mk-${generateUnique()}`, message_id: '<test@mailkube>' } },
    ]);

    const isDone = await enqueueInvitation(to);
    await pollFor(isDone);

    const requests = await getMailkubeSendRequests(to);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/mta/v1/emails');
    expect(request.headers['Authorization'] ?? request.headers['authorization']).toEqual([
      'Bearer mk_integration_test',
    ]);
    expect((request.headers['User-Agent'] ?? request.headers['user-agent'])[0]).toMatch(
      /^mailkube-node\/\S+ hive-console\/\S+$/,
    );
    expect(parseBody(request)).toMatchObject({
      from: 'no-reply@graphql-hive.com',
      to,
      subject: `You have been invited to join ${organizationName}`,
      html: expect.stringContaining(link),
    });
  });

  test.concurrent('retries a send Mailkube fails on its side', async () => {
    const to = `${generateUnique()}@example.com`;
    await mockMailkubeSend(to, [
      { statusCode: 500, body: { name: 'application_error', message: 'Try again' } },
      { statusCode: 200, body: { id: `mk-${generateUnique()}` } },
    ]);

    const isDone = await enqueueInvitation(to);
    await pollFor(isDone, { maxWait: 60_000 });

    const requests = await getMailkubeSendRequests(to);
    expect(requests).toHaveLength(2);
    expect(parseBody(requests[1])).toEqual(parseBody(requests[0]));
  });

  test.concurrent('does not retry a message Mailkube refuses for good', async () => {
    const to = `${generateUnique()}@example.com`;
    await mockMailkubeSend(to, [
      {
        statusCode: 422,
        body: { name: 'validation_error', message: 'Invalid recipient', statusCode: 422 },
      },
    ]);

    const isDone = await enqueueInvitation(to);
    await pollFor(isDone);

    await expect(getMailkubeSendRequests(to)).resolves.toHaveLength(1);
  });
});
