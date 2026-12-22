import { Resend } from 'resend';

// Budget includes base64 line breaks, MIME headers and room for provider formatting.
export async function previews(files, budget = 12000000) {
  const attachments = [];
  try {
    const { default: sharp } = await import('sharp');
    for (const [index, file] of files.entries()) {
      if (!file) continue;
      try {
        const input = sharp(file, {limitInputPixels: 50000000});
        if (!['jpeg','png','webp','heif'].includes((await input.metadata()).format)) continue;
        const bytes = await input.rotate().resize(1440,1440,{fit:'inside',withoutEnlargement:true})
          .jpeg({quality:76}).toBuffer();
        const encoded = 4*Math.ceil(bytes.length/3);
        const cost = encoded + 2*Math.ceil(encoded/76) + 2048;
        if (cost>budget) continue;
        budget -= cost;
        attachments.push({filename:'photo-'+(index+1)+'.jpg',content:bytes.toString('base64')});
      } catch { /* Unreadable or unsupported original stays on disk. */ }
    }
  } catch { /* Missing native codec must not block the text. */ }
  return attachments;
}

export async function buildMessage(env, enquiry, files, textOnly) {
  const referenceCode =
    enquiry.reference_code ||
    `FP-${String(enquiry.id)
      .replaceAll('-', '')
      .slice(0, 8)
      .toUpperCase()}`;

  const text = [
    'NEW FLEET PARLOUR QUOTE ENQUIRY',
    '================================',
    '',
    `Reference Number: ${referenceCode}`,
    '',
    'CUSTOMER DETAILS',
    '----------------',
    `Name: ${enquiry.full_name}`,
    `Phone: ${enquiry.phone}`,
    `Email: ${enquiry.email}`,
    '',
    'LOCATION',
    '--------',
    `Suburb/Postcode: ${enquiry.suburb_postcode}`,
    `Job Address: ${enquiry.service_address || '-'}`,
    '',
    'VEHICLE / JOB DETAILS',
    '---------------------',
    `Vehicle/Job Type: ${enquiry.vehicle_type}`,
    `Make/Model: ${enquiry.make_model || '-'}`,
    `Registration: ${enquiry.registration || '-'}`,
    '',
    'SERVICE DETAILS',
    '---------------',
    `Service Required: ${enquiry.service_required}`,
    `Parts to Polish: ${enquiry.parts_to_polish}`,
    `Condition: ${enquiry.condition}`,
    `Preferred Date: ${enquiry.preferred_date || '-'}`,
    '',
    'SITE INFORMATION',
    '----------------',
    `Power Available: ${enquiry.power_available}`,
    `Covered Work Area: ${enquiry.covered_work_area || '-'}`,
    '',
    'JOB DETAILS',
    '-----------',
    enquiry.job_details || '-',
    '',
    '================================',
    `Fleet Parlour Enquiry Reference: ${referenceCode}`,
    '',
    `Internal ID: ${enquiry.id}`
  ].join('\n');


  const attachments = textOnly ? [] : await previews(files,12000000-4*Buffer.byteLength(text)-65536);
  return {
    from: env.NOTIFY_FROM || 'Fleet Parlour Website <quotes@fleetparlour.com.au>',
    to: [env.NOTIFY_TO],
    replyTo: enquiry.email,
    subject: `[${referenceCode}] New Quote Enquiry — ${enquiry.full_name} — ${enquiry.service_required}`.replace(/[\r\n]/g,' '),
    text: text + '\nPhoto previews: ' + attachments.length + '/' + files.length +
      '. Check the private enquiry record for originals.',
    ...(attachments.length ? {attachments} : {})
  };
}

export function deliver(env, message, idempotencyKey) {
  return new Resend(env.RESEND_API_KEY).emails.send(message,{
    idempotencyKey, signal: AbortSignal.timeout(30000)
  });
}
