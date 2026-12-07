/**
 * @file Documents for the AI scenario to answer from.
 *
 * The seeded chunks are lorem ipsum with no vectors, so `ai:reembed` leaves
 * them out and every question would come back "not in the documents" without
 * the model ever writing. This uploads three short documents to the first
 * tenant the way the web does (presign, PUT the bytes, confirm), as its admin,
 * waits until each is indexed (embedded by Ollama in this run), and makes their
 * topics the scenario's questions.
 */

import { writeFileSync } from 'node:fs';
import { ACCOUNTS, type Accounts } from './seed';

const API = 'http://localhost:3000/api/v1';
const INDEXED_WITHIN_MS = 180_000;

const DOCUMENTS = [
  {
    title: 'Refund policy',
    topic: 'refunds for annual plans',
    text: '# Refund policy\n\nAnnual plans can be refunded in full within 30 days of purchase. After 30 days, refunds are prorated by the unused months. Refunds go back to the original card within 5 to 10 business days. Monthly plans are not refunded, but can be canceled at any time and stay active until the end of the period.\n',
  },
  {
    title: 'Resetting a password',
    topic: 'resetting a forgotten password',
    text: '# Resetting a password\n\nOn the sign-in page, choose "Forgot password" and enter your work email. A reset link arrives within a few minutes and stays valid for one hour. If two-step sign-in is on, you will be asked for a code after choosing the new password. An administrator can also send the link from the People page.\n',
  },
  {
    title: 'Shipping times',
    topic: 'shipping times for hardware orders',
    text: '# Shipping times\n\nHardware orders ship from our warehouse within two business days. Standard delivery takes 3 to 5 business days, and express delivery takes 1 to 2. Orders placed after 2 pm ship the next business day. A tracking number is emailed as soon as the parcel leaves the warehouse.\n',
  },
];

/** A cookie-keeping caller of the gateway, signed in as `email`. */
async function signedIn(email: string, password: string) {
  const cookies = new Map<string, string>();
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const raw of response.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      const at = pair.indexOf('=');
      cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    if (!response.ok) {
      throw new Error(
        `${method} ${path}: ${response.status} ${await response.text()}`,
      );
    }
    return ((await response.json()) as { data?: unknown }).data;
  };
  await send('POST', '/auth/login', { email, password });
  return send;
}

/** Uploads and indexes the documents, then rewrites the accounts file's questions. */
export async function indexAiDocuments(accounts: Accounts): Promise<void> {
  const tenant = accounts.tenants[0];
  const admin = tenant.agents.find((a) => a.id === tenant.adminId);
  if (!admin) throw new Error(`${tenant.slug}'s admin isn't among its agents`);
  const send = await signedIn(admin.email, accounts.password);

  const ids: string[] = [];
  for (const doc of DOCUMENTS) {
    const bytes = Buffer.from(doc.text, 'utf8');
    const fileName = `${doc.title.toLowerCase().replace(/ /g, '-')}.md`;
    const presigned = (await send('POST', '/documents/presign', {
      contentType: 'text/markdown',
      sizeBytes: bytes.length,
      fileName,
    })) as { uploadUrl: string; uploadMethod: string; objectPath: string };
    const put = await fetch(presigned.uploadUrl, {
      method: presigned.uploadMethod,
      headers: { 'content-type': 'text/markdown' },
      body: bytes,
    });
    if (!put.ok)
      throw new Error(
        `upload of ${fileName}: ${put.status} ${await put.text()}`,
      );
    const confirmed = (await send('POST', '/documents/confirm', {
      objectPath: presigned.objectPath,
      title: doc.title,
      fileName,
      isOrganizationWide: true,
    })) as { id: string };
    ids.push(confirmed.id);
  }

  const deadline = Date.now() + INDEXED_WITHIN_MS;
  for (const id of ids) {
    for (;;) {
      const { status } = (await send('GET', `/documents/${id}`)) as {
        status: string;
      };
      if (status === 'INDEXED') break;
      if (status === 'FAILED')
        throw new Error(`document ${id} failed to index`);
      if (Date.now() > deadline)
        throw new Error(`document ${id} still ${status} after 3 minutes`);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  tenant.phrases = DOCUMENTS.map((doc) => doc.topic);
  writeFileSync(ACCOUNTS, JSON.stringify(accounts));
  console.log(`AI documents: ${ids.length} indexed for ${tenant.slug}`);
}
