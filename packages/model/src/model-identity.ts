/**
 * Return the stable comparison key used to group the same upstream model.
 *
 * This deliberately does not rewrite the model sent to a provider. It only
 * removes an explicit, well-known namespace when that namespace is part of
 * the public model reference. Unknown tenant/custom namespaces and every
 * model suffix are retained so distinct fine-tunes and dated releases do not
 * collapse into one group.
 */
export function canonicalModelId(model: string): string {
  let canonical = String(model ?? '').trim().toLowerCase();
  if (!canonical) return '';

  for (const prefix of ['openai/', 'anthropic/', 'google/']) {
    if (canonical.startsWith(prefix)) {
      canonical = canonical.slice(prefix.length);
      break;
    }
  }

  // Google APIs commonly expose `models/<id>`. The namespace is removed only
  // for model families whose Google ownership is unambiguous from the ID.
  // `models/gpt-4o`, `models/custom-tenant/...`, etc. stay namespaced.
  if (canonical.startsWith('models/')) {
    const candidate = canonical.slice('models/'.length);
    if (isRecognizedGoogleModelId(candidate)) canonical = candidate;
  }

  return canonical;
}

function isRecognizedGoogleModelId(model: string): boolean {
  return /^(?:gemini|gemma|imagen|veo)(?:$|[\d._:/-])/.test(model);
}
