import { createRequire } from 'node:module';
import { InvalidRequestError, MailkubeError, version } from '@mailkube/mailkube-node';
import { EmailSendError } from './email-send-error';
import { createEmailProvider } from './providers';

const sent: Array<Record<string, unknown>> = [];

vi.mock('sendmail', () => ({
  default:
    () => (mail: Record<string, unknown>, callback: (err: Error | null, reply: string) => void) => {
      sent.push(mail);
      if (String(mail.to).endsWith('@refused.test')) {
        callback(new Error('SMTP code:550 msg:550 5.1.1 No such user'), '');
        return;
      }
      // sendmail hands back the last reply it read: the server's answer to QUIT.
      callback(null, '221 2.0.0 Bye\r\n');
    },
}));

const sendMail = vi.fn();
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail }) } }));

/** The message `sendmail` would put on the wire, built by the mailcomposer it depends on. */
function buildLikeSendmail(mail: Record<string, unknown>): Promise<string> {
  const requireFromSendmail = createRequire(createRequire(import.meta.url).resolve('sendmail'));
  const mailcomposer = requireFromSendmail('mailcomposer');
  return new Promise((resolve, reject) =>
    mailcomposer(mail).build((err: Error | null, message: Buffer) =>
      err ? reject(err) : resolve(message.toString()),
    ),
  );
}

const email = { to: 'someone@example.com', subject: 'Invitation', body: '<p>Hi</p>' };

describe('postmark provider', () => {
  afterEach(() => vi.unstubAllGlobals());

  const provider = () =>
    createEmailProvider(
      { provider: 'postmark', token: 'token-1', messageStream: 'outbound' },
      'hive@example.com',
    );

  test('returns the accepted status and the Postmark message id', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ MessageID: 'pm-1', ErrorCode: 0, Message: 'OK' }), {
          status: 200,
          statusText: 'OK',
        }),
      ),
    );

    await expect(provider().send(email)).resolves.toEqual({
      statusCode: 200,
      statusText: 'OK',
      messageId: 'pm-1',
    });
  });

  test('a rejected recipient is an EmailSendError with the Postmark code and message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ErrorCode: 406,
            Message: 'You tried to send to a recipient that has been marked as inactive.',
          }),
          { status: 422, statusText: 'Unprocessable Entity' },
        ),
      ),
    );

    const error = await provider()
      .send(email)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(EmailSendError);
    expect(error).toMatchObject({
      provider: 'postmark',
      statusCode: 422,
      statusText:
        'You tried to send to a recipient that has been marked as inactive. (error code 406)',
      errorCode: '406',
      message: 'You tried to send to a recipient that has been marked as inactive.',
    });
  });

  test('a non-JSON failure keeps the HTTP status and reason phrase', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response('upstream down', { status: 503, statusText: 'Service Unavailable' }),
        ),
    );

    await expect(provider().send(email)).rejects.toMatchObject({
      provider: 'postmark',
      statusCode: 503,
      statusText: 'Service Unavailable',
      errorCode: null,
    });
  });
});

describe('mailkube provider', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const provider = (baseUrl: string | null = null) =>
    createEmailProvider(
      { provider: 'mailkube', apiKey: 'mk_test', baseUrl, userAgentSuffix: 'hive-console/test' },
      'hive@example.com',
    );

  const stubFetch = (response: Response) => {
    const fetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };

  const apiError = (body: unknown, init: ResponseInit) =>
    stubFetch(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        headers: { 'Content-Type': 'application/json' },
        ...init,
      }),
    );

  const rejection = (send: Promise<unknown>) =>
    send.then(
      () => null,
      (e: unknown) => e,
    );

  test('returns the accepted status and the Mailkube email id', async () => {
    const fetch = stubFetch(
      new Response(JSON.stringify({ id: 'mk-1', message_id: '<a@mailkube>' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(provider().send(email)).resolves.toEqual({
      statusCode: 200,
      statusText: 'OK',
      messageId: 'mk-1',
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe('https://api.mailkube.com/mta/v1/emails');
    expect(init.method).toBe('POST');
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer mk_test');
    expect(headers.get('User-Agent')).toBe(`mailkube-node/${version} hive-console/test`);
    expect(JSON.parse(init.body)).toEqual({
      from: 'hive@example.com',
      to: 'someone@example.com',
      subject: 'Invitation',
      html: '<p>Hi</p>',
    });
  });

  test('sends to the configured base URL', async () => {
    const fetch = stubFetch(new Response(JSON.stringify({ id: 'mk-1' }), { status: 200 }));

    await provider('http://mailkube.test/mta/v1/').send(email);

    expect(String(fetch.mock.calls[0][0])).toBe('http://mailkube.test/mta/v1/emails');
  });

  test('ignores MAILKUBE_BASE_URL from the environment', async () => {
    vi.stubEnv('MAILKUBE_BASE_URL', 'http://elsewhere.test/');
    const fetch = stubFetch(new Response(JSON.stringify({ id: 'mk-1' }), { status: 200 }));

    await provider().send(email);

    expect(String(fetch.mock.calls[0][0])).toBe('https://api.mailkube.com/mta/v1/emails');
  });

  test('a rejected recipient is an EmailSendError with the Mailkube error name and message', async () => {
    apiError(
      { name: 'validation_error', message: 'Invalid recipient', statusCode: 422 },
      { status: 422 },
    );

    const error = await rejection(provider().send(email));

    expect(error).toBeInstanceOf(EmailSendError);
    expect(error).toMatchObject({
      provider: 'mailkube',
      statusCode: 422,
      statusText: 'Invalid recipient (validation_error)',
      errorCode: 'validation_error',
    });
    expect((error as EmailSendError).cause).toBeInstanceOf(InvalidRequestError);
  });

  test('an error name without a message is written once', async () => {
    apiError({ name: 'quota_exceeded', statusCode: 422 }, { status: 422 });

    await expect(provider().send(email)).rejects.toMatchObject({
      statusCode: 422,
      statusText: 'quota_exceeded',
      errorCode: 'quota_exceeded',
    });
  });

  test('a refused API key keeps the status and error name', async () => {
    apiError(
      { name: 'invalid_api_key', message: 'Invalid API key', statusCode: 403 },
      { status: 403 },
    );

    await expect(provider().send(email)).rejects.toMatchObject({
      provider: 'mailkube',
      statusCode: 403,
      errorCode: 'invalid_api_key',
    });
  });

  test('a non-JSON failure keeps the HTTP status', async () => {
    stubFetch(new Response('<html>Bad Gateway</html>', { status: 502 }));

    await expect(provider().send(email)).rejects.toMatchObject({
      provider: 'mailkube',
      statusCode: 502,
      statusText: 'HTTP 502',
      errorCode: null,
    });
  });

  test('a rate-limited call is an EmailSendError', async () => {
    apiError(
      { name: 'rate_limit_exceeded', message: 'Too many requests', statusCode: 429 },
      { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '2' } },
    );

    await expect(provider().send(email)).rejects.toMatchObject({
      statusCode: 429,
      errorCode: 'rate_limit_exceeded',
    });
  });

  test('a timeout rejects with the error fetch threw', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout));

    await expect(provider().send(email)).rejects.toBe(timeout);
  });

  test('a connection failure rejects with the error fetch threw', async () => {
    const failure = new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND') });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(failure));

    await expect(provider().send(email)).rejects.toBe(failure);
  });

  test('a success without a JSON body is not an EmailSendError', async () => {
    stubFetch(new Response('', { status: 200 }));

    const error = await rejection(provider().send(email));

    expect(error).toBeInstanceOf(MailkubeError);
    expect(error).not.toBeInstanceOf(EmailSendError);
  });

  test('an API key the SDK cannot send stops the provider at creation, without echoing it', () => {
    const create = () =>
      createEmailProvider(
        {
          provider: 'mailkube',
          apiKey: 'mk_secret\nkey',
          baseUrl: null,
          userAgentSuffix: 'hive-console/test',
        },
        'hive@example.com',
      );

    expect(create).toThrow(MailkubeError);
    expect(create).toThrow(/apiKey/);
    expect(create).not.toThrow(/mk_secret/);
  });
});

describe('smtp provider', () => {
  const provider = () =>
    createEmailProvider(
      {
        provider: 'smtp',
        protocol: 'smtp',
        host: 'mail.example.com',
        port: 587,
        auth: { user: 'u', pass: 'p' },
        tls: { rejectUnauthorized: true },
        ignoreTLS: false,
      },
      'hive@example.com',
    );

  beforeEach(() => {
    sendMail.mockReset();
  });

  test('returns the reply code, the reply and the message id', async () => {
    sendMail.mockResolvedValue({
      messageId: '<abc@mail.example.com>',
      response: '250 2.0.0 OK: queued as 123',
      accepted: [email.to],
      rejected: [],
      pending: [],
      envelope: {},
    });

    await expect(provider().send(email)).resolves.toEqual({
      statusCode: 250,
      statusText: '250 2.0.0 OK: queued as 123',
      messageId: '<abc@mail.example.com>',
    });
  });

  test('a server rejection is an EmailSendError with the reply', async () => {
    sendMail.mockRejectedValue(
      Object.assign(new Error('Message rejected'), {
        code: 'EENVELOPE',
        responseCode: 550,
        response: '550 5.1.1 No such user',
        command: 'RCPT TO',
      }),
    );

    await expect(provider().send(email)).rejects.toMatchObject({
      provider: 'smtp',
      statusCode: 550,
      statusText: '550 5.1.1 No such user',
      errorCode: 'EENVELOPE',
    });
  });

  test('a connection failure is passed through untouched', async () => {
    const failure = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNECTION' });
    sendMail.mockRejectedValue(failure);

    await expect(provider().send(email)).rejects.toBe(failure);
  });
});

describe('sendmail provider', () => {
  const provider = () => createEmailProvider({ provider: 'sendmail' }, 'hive@example.com');

  test('returns the SMTP reply', async () => {
    await expect(provider().send(email)).resolves.toEqual({
      statusCode: 221,
      statusText: '221 2.0.0 Bye',
      messageId: null,
    });
  });

  test('a refused recipient is an EmailSendError with the reply code and text', async () => {
    await expect(provider().send({ ...email, to: 'nobody@refused.test' })).rejects.toMatchObject({
      provider: 'sendmail',
      statusCode: 550,
      statusText: '550 5.1.1 No such user',
    });
  });

  test('no line of the message starts with a dot, which SMTP would drop (#7702)', async () => {
    const url =
      'https://graphql-hive-dataservicelayer-prod.proddsl.zzzzzzz.aa.bbbbbb.cccc/join/3f6f16d1c';

    // Quoted-printable wraps at 76 characters; slide the URL through every alignment.
    for (let pad = 0; pad < 80; pad++) {
      sent.length = 0;
      await provider().send({
        to: 'someone@example.com',
        subject: 'Invitation',
        body: `<p>${'x'.repeat(pad)}<a href="${url}">${url}</a></p>`,
      });
      const message = await buildLikeSendmail(sent[0]);
      expect(message.split(/\r?\n/).filter(line => line.startsWith('.'))).toEqual([]);
    }
  });
});

describe('mock provider', () => {
  test('a +bounce recipient is rejected like an inactive Postmark recipient and not kept', async () => {
    const provider = createEmailProvider({ provider: 'mock' }, 'hive@example.com');

    await expect(
      provider.send({ ...email, to: 'someone+bounce@example.com' }),
    ).rejects.toMatchObject({
      provider: 'mock',
      statusCode: 422,
      statusText:
        'You tried to send to a recipient that has been marked as inactive. (error code 406)',
      errorCode: '406',
    });
    expect(provider.history).toEqual([]);
  });
});
