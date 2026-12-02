import {
  EdgeEnv,
  authenticateEdgeRequest,
  getJwtSecretFromEnv,
  getCorsHeaders
} from '../_shared/security';

interface PagesContext {
  request: Request;
  env: EdgeEnv;
  params: {
    filename?: string;
  };
}

const STRICT_UPLOAD_NAME_REGEX = /^doc_[a-zA-Z0-9_-]{12,64}\.(jpg|png|webp|pdf)$/i;
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf'
]);

export const onRequestGet = async (context: PagesContext): Promise<Response> => {
  const { request, env, params } = context;
  const rawName = String(params.filename || '');

  // Reject any path traversal markers, encoded slashes, or non-matching filenames immediately
  if (
    !rawName ||
    rawName.includes('..') ||
    rawName.includes('/') ||
    rawName.includes('\\') ||
    !STRICT_UPLOAD_NAME_REGEX.test(rawName)
  ) {
    return new Response('Not found', { status: 404 });
  }

  if (!env.DB) {
    return new Response('Service unavailable', { status: 503 });
  }

  const jwtSecret = getJwtSecretFromEnv(env);
  if (!jwtSecret) {
    return new Response('Authentication service not configured', { status: 503 });
  }

  // Require authenticated active session (and reject incomplete mandatory MFA setup sessions)
  const auth = await authenticateEdgeRequest(request, env.DB, jwtSecret, env, false);
  if (!auth.user) {
    return new Response(auth.error || 'Authentication required', {
      status: auth.status || 401,
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  }

  try {
    const row = await env.DB.prepare(
      'SELECT content_type, data_base64, uploaded_by FROM uploads WHERE filename = ?'
    )
      .bind(rawName)
      .first<{ content_type: string; data_base64: string; uploaded_by: string | null }>();

    if (!row) {
      return new Response('File not found', {
        status: 404,
        headers: { 'Cache-Control': 'private, no-store' }
      });
    }

    const isManagerOrSuper = ['Super Admin', 'Store Manager'].includes(auth.user.role);
    const isOwner = Boolean(row.uploaded_by && row.uploaded_by === auth.user.id);
    if (!isManagerOrSuper && !isOwner) {
      return new Response('Forbidden', {
        status: 403,
        headers: {
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }

    const safeMime = (row.content_type || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(safeMime)) {
      return new Response('Unsupported file type', { status: 415 });
    }

    const binaryStr = atob(row.data_base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }

    const disposition = safeMime === 'application/pdf' ? 'attachment' : 'inline';
    const corsHeaders = getCorsHeaders(request, env);

    return new Response(bytes, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': safeMime,
        'Content-Disposition': `${disposition}; filename="${rawName}"`,
        'Cache-Control': 'private, no-store, no-cache, must-revalidate',
        Pragma: 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'"
      }
    });
  } catch {
    return new Response('Error reading file', {
      status: 500,
      headers: { 'Cache-Control': 'private, no-store' }
    });
  }
};
