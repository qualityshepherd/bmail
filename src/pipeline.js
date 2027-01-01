import { EmailMessage } from 'cloudflare:email'
import { parseRawEmail } from './mime.js'
import { anyPatternMatches, fromBareIp } from './match.js'
import {
  getBlocklistPatterns, getSpamPatterns, insertEmail, insertAttachment, getEmailByMessageId,
  deleteEmailsByIds, isDuplicateKeyError, getSetting, isKnownRecipient, recordKnownRecipient,
  incrementSmsNotificationCount
} from './db.js'
import { classifySmsNotification, buildNewMailSmsPayload, buildSmsPauseWarning, SMS_NOTIFICATION_WINDOW_MS } from './notifications.js'
import { isOversizedRawMessage, attachmentAllowed } from './inbound-limits.js'
import { fillContactName } from './db-contacts.js'

// Runs the full inbound pipeline for one message. Returns { dropped: true }
// if the sender was blocklisted or at a bare ip, { duplicate: true } if this message was
// already processed (Cloudflare can retry delivery on timeout/non-2xx),
// otherwise { dropped: false, emailId }.
// Callers (the email() handler) are responsible for the top-level try/catch
// and fallback-forward behavior described in spec section 2.5.
export async function ingestEmail ({ message, env }) {
  const fullFrom = message.headers.get('from') || message.from

  const blocklistPatterns = await getBlocklistPatterns(env.DB)
  if (anyPatternMatches(blocklistPatterns, message.from, fullFrom) || fromBareIp(message.from, fullFrom)) {
    return { dropped: true }
  }

  // Break-glass mode for catch-all abuse: when set, only addresses that have
  // already received real (non-spam) mail before get through. Anything else -
  // freshly guessed/bombed local-parts included - is dropped before any
  // parsing or D1/R2 writes happen. Off by default; see settings/filters.
  if ((await getSetting(env.DB, 'catchAllMode')) === 'known-only') {
    if (!(await isKnownRecipient(env.DB, message.to))) {
      return { dropped: true }
    }
  }

  const spamPatterns = await getSpamPatterns(env.DB)
  const isSpam = spamPatterns.length > 0 &&
    (anyPatternMatches(spamPatterns, message.from, fullFrom) || anyPatternMatches(spamPatterns, message.to))

  // Only addresses seen receiving genuine mail get remembered - an alias that
  // shows up exclusively via spam never earns a spot on the allow-list above.
  if (!isSpam) await recordKnownRecipient(env.DB, message.to, Date.now())

  const authResults = message.headers.get('authentication-results') || ''
  const dmarcMatch = authResults.match(/\bdmarc=(\w+)/i)
  const dmarcResult = dmarcMatch ? dmarcMatch[1].toLowerCase() : null

  // rawSize is free (no stream read needed) - reject before postal-mime
  // parses the whole thing. Throwing hits the normal fallback-forward path.
  if (isOversizedRawMessage(message.rawSize)) {
    throw new Error(`Message too large to parse (${message.rawSize} bytes)`)
  }

  const parsed = await parseRawEmail(message.raw)
  const messageId = parsed.messageId || message.headers.get('message-id')

  const MAX_BODY_CHARS = 100 * 1024
  let body = parsed.text || ''
  const bodyTruncated = body.length > MAX_BODY_CHARS
  if (bodyTruncated) body = body.slice(0, MAX_BODY_CHARS) + '\n\n[Message truncated — full email forwarded to your fallback address]'

  // Fast path: catches the common retry case (the earlier attempt already
  // fully completed) without touching attachment/SMS logic at all. Messages
  // with no Message-ID at all can't be deduped this way and just proceed
  // normally - there's no reliable identity to check.
  if (messageId) {
    const existing = await getEmailByMessageId(env.DB, messageId)
    if (existing) {
      return { dropped: false, duplicate: true, emailId: existing.id }
    }
  }

  let emailId
  try {
    emailId = await insertEmail(env.DB, {
      sender: message.from,
      recipient: message.to,
      subject: parsed.subject,
      body,
      messageId,
      inReplyTo: message.headers.get('in-reply-to'),
      listUnsubscribe: message.headers.get('list-unsubscribe'),
      listUnsubscribePost: message.headers.get('list-unsubscribe-post'),
      dmarcResult,
      createdAt: Date.now(),
      senderDisplay: parsed.senderDisplay,
      fromAddress: parsed.fromAddress,
      cc: parsed.cc,
      replyTo: parsed.replyTo,
      status: isSpam ? 'spam' : 'inbox'
    })
  } catch (err) {
    // Race window: two near-simultaneous retries both passed the check
    // above before either had inserted. The unique index catches what the
    // application-level check couldn't - treat this as "already processed",
    // not a real pipeline failure that should trigger fallback-forward.
    if (isDuplicateKeyError(err) && messageId) {
      const existing = await getEmailByMessageId(env.DB, messageId)
      if (existing) return { dropped: false, duplicate: true, emailId: existing.id }
    }
    throw err
  }

  // their From line can fill a blank name on someone you already know -
  // never makes a contact, and spam or a failed dmarc gets no say
  if (!isSpam && dmarcResult !== 'fail') {
    await fillContactName(env.DB, parsed.fromAddress || message.from, parsed.senderDisplay).catch(() => {})
  }

  const uploadedR2Keys = []
  let totalAttachmentBytes = 0
  let attachmentCount = 0
  try {
    for (const attachment of parsed.attachments) {
      if (!attachmentAllowed({ byteLength: attachment.content.byteLength, totalBytesSoFar: totalAttachmentBytes, countSoFar: attachmentCount })) continue
      totalAttachmentBytes += attachment.content.byteLength
      attachmentCount++
      // R2 keys are internal identifiers, never user data - the filename
      // (attacker-controlled MIME content) lives only in D1.
      const r2Key = `attachments/${emailId}/${crypto.randomUUID()}`
      await env.ATTACHMENTS.put(r2Key, attachment.content, {
        httpMetadata: { contentType: attachment.contentType }
      })
      uploadedR2Keys.push(r2Key)
      await insertAttachment(env.DB, {
        emailId,
        filename: attachment.filename,
        contentType: attachment.contentType,
        r2Key,
        size: attachment.content.byteLength
      })
    }
  } catch (err) {
    // Roll back the email row and any R2 objects already written so that
    // Cloudflare's retry sees a clean slate rather than a duplicate message_id.
    await Promise.allSettled([
      deleteEmailsByIds(env.DB, [emailId]),
      ...uploadedR2Keys.map((key) => env.ATTACHMENTS.delete(key))
    ])
    throw err
  }

  if (bodyTruncated && message.canBeForwarded) {
    await message.forward(env.FALLBACK_EMAIL)
  }

  // Real-time per-email ping instead of an hourly digest - only for mail
  // that actually reaches the inbox, gated by a hard volume cap (see
  // notifications.js) so a spam blast can't turn into an SMS flood on top
  // of everything else. Never let a notification failure undo a
  // successfully ingested email.
  if (!isSpam && env.SMS_GATEWAY_ADDRESS) {
    try {
      const count = await incrementSmsNotificationCount(env.DB, Date.now(), SMS_NOTIFICATION_WINDOW_MS)
      const action = classifySmsNotification(count)
      if (action === 'send') {
        await sendSms(env, buildNewMailSmsPayload({ sender: parsed.senderDisplay || message.from, subject: parsed.subject }))
      } else if (action === 'warn') {
        await sendSms(env, buildSmsPauseWarning())
      }
    } catch (err) {
      console.error('Bmail SMS notification failed:', err)
    }
  }

  return { dropped: false, emailId }
}

export async function sendSms (env, payload, from) {
  const sender = from || (env.EMAIL_DOMAIN ? `alerts@${env.EMAIL_DOMAIN}` : env.FALLBACK_EMAIL)

  if (env.RESEND_API_KEY) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ from: sender, to: [env.SMS_GATEWAY_ADDRESS], subject: 'Bmail', text: payload })
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      throw new Error(err.message || `Resend SMS error ${res.status}`)
    }
    return
  }

  const mimeMessage = [
    `From: ${sender}`,
    `To: ${env.SMS_GATEWAY_ADDRESS}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    payload
  ].join('\r\n')
  const message = new EmailMessage(sender, env.SMS_GATEWAY_ADDRESS, mimeMessage)
  await env.SMS_GATEWAY.send(message)
}
