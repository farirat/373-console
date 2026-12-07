import { humanId } from 'human-id';
import { getServiceHost } from './utils';

type RecordedRequest = {
  body: {
    contentType: 'application/json';
  };
  headers: {
    [key: string]: string[];
  };
  method: 'POST' | 'GET' | 'PUT' | 'DELETE' | 'PATCH';
  path: string;
};

/** The recorded requests, all of them or those matching the MockServer `httpRequest` filter. */
export async function getRecordedRequests(filter?: object): Promise<Array<RecordedRequest>> {
  const dockerAddress = await getServiceHost('mock_server', 3042);
  const res = await fetch(`http://${dockerAddress}/mockserver/retrieve?type=REQUESTS`, {
    method: 'PUT',
    headers: {
      accept: 'application/json',
    },
    body: filter ? JSON.stringify(filter) : undefined,
  });

  return res.json();
}

const mailkubeSendPath = '/mta/v1/emails';

function mailkubeSendMatcher(to: string) {
  return {
    method: 'POST',
    path: mailkubeSendPath,
    body: { type: 'JSON', json: { to }, matchType: 'ONLY_MATCHING_FIELDS' },
  };
}

/**
 * Scripts the Mailkube send endpoint for one recipient: each response answers one request, in
 * order, and the last one keeps answering.
 */
export async function mockMailkubeSend(
  to: string,
  responses: Array<{ statusCode: number; body: object }>,
): Promise<void> {
  const dockerAddress = await getServiceHost('mock_server', 3042);
  const res = await fetch(`http://${dockerAddress}/mockserver/expectation`, {
    method: 'PUT',
    body: JSON.stringify(
      responses.map((response, index) => ({
        httpRequest: mailkubeSendMatcher(to),
        httpResponse: {
          statusCode: response.statusCode,
          headers: { 'Content-Type': ['application/json'] },
          body: JSON.stringify(response.body),
        },
        priority: responses.length - index,
        times: index < responses.length - 1 ? { remainingTimes: 1, unlimited: false } : undefined,
      })),
    ),
  });

  if (!res.ok) {
    throw new Error(`Failed to create the Mailkube send expectations: ${await res.text()}`);
  }
}

/** The requests the Mailkube send endpoint received for the recipient. */
export function getMailkubeSendRequests(to: string): Promise<Array<RecordedRequest>> {
  return getRecordedRequests(mailkubeSendMatcher(to));
}

export async function generateMockEndpoint(): Promise<{
  url: string;
  path: string;
}> {
  let dockerAddress = await getServiceHost('mock_server', 3042);
  const path = `/random/${humanId({
    separator: '-',
    adjectiveCount: 1,
    addAdverb: true,
    capitalize: false,
  })}`;

  const res = await fetch(`http://${dockerAddress}/mockserver/expectation`, {
    method: 'PUT',
    body: JSON.stringify({
      httpRequest: {
        method: 'POST',
        path,
      },
      httpResponse: {
        statusCode: 200,
        body: 'ok',
      },
    }),
  });

  if (!res.ok) {
    console.log(await res.json());
    throw new Error('Failed to create mock endpoint');
  }

  const url = `http://mock_server:3042${path}`;

  return {
    url,
    path,
  };
}
