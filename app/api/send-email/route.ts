import { NextRequest, NextResponse } from 'next/server';
import { isAuthorized } from '@/lib/server/auth';
import { sendResume } from '@/lib/server/mailer';
import { isValidEmail, sanitize } from '@/lib/server/utils';
import { findSent, recordSent } from '@/lib/server/sent-log';

export const runtime = 'nodejs';

const IS_DEV = process.env.NODE_ENV !== 'production';

export async function POST(req: NextRequest) {
  if (!isAuthorized(req.headers.get('authorization'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => ({}));
  const recipient = typeof body?.recipient === 'string' ? body.recipient.trim() : '';
  const force = body?.force === true;

  if (!isValidEmail(recipient)) {
    return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 });
  }

  if (!force) {
    const previous = await findSent(recipient);
    if (previous) {
      return NextResponse.json(
        {
          error: 'You have already sent the resume to this email.',
          alreadySent: true,
          sentAt: previous.sentAt,
          count: previous.count,
        },
        { status: 409 },
      );
    }
  }

  try {
    await sendResume(recipient);
    console.log(`Resume sent to ${recipient}`);
  } catch (err) {
    const detail = sanitize((err as Error).message);
    console.error(`Failed to send to ${recipient}: ${detail}`);
    const payload: { error: string; detail?: string } = {
      error: 'Failed to send email. Please check the email configuration.',
    };
    if (IS_DEV) payload.detail = detail;
    return NextResponse.json(payload, { status: 500 });
  }

  // The email already went out; a failure to log it shouldn't be reported as a send failure.
  try {
    await recordSent(recipient);
  } catch (err) {
    console.error(`Sent to ${recipient} but could not record it: ${sanitize((err as Error).message)}`);
  }
  return NextResponse.json({ message: 'Email sent successfully.' });
}
