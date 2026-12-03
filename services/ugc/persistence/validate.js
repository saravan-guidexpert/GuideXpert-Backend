'use strict';

const { CONTENT_TYPES } = require('./schema');

const PUBLIC_HOSTS = new Set(['instagram.com', 'youtube.com', 'youtu.be']);

function failure(code, message) {
  return { ok: false, code, message };
}

function absent(availability) {
  return { value: null, availability };
}

function countMetric(field) {
  if (!field) return absent('missing');
  const availability = field.availability;
  if (!['present', 'zero', 'missing', 'hidden', 'unsupported'].includes(availability)) {
    return failure('invalid_metric', 'A metric availability value is not recognized.');
  }
  if (field.derived === true || field.derivedFrom || field.copiedFrom) {
    return failure('fabricated_metric', 'A derived metric cannot be stored.');
  }
  if (availability === 'zero') {
    if (field.value !== 0) return failure('invalid_metric', 'A zero metric must keep the value 0.');
    return { value: 0, availability: 'zero' };
  }
  if (availability === 'present') {
    if (typeof field.value !== 'number' || !Number.isSafeInteger(field.value) || field.value <= 0) {
      return failure('invalid_metric', 'A present count must be a safe positive integer.');
    }
    return { value: field.value, availability: 'present' };
  }
  if (field.value != null) return failure('invalid_metric', 'An unavailable count must not carry a value.');
  return absent(availability);
}

function textMetric(field, fallback) {
  if (!field) return absent(fallback || 'missing');
  const availability = field.availability;
  if (!['present', 'zero', 'missing', 'hidden', 'unsupported'].includes(availability)) {
    return failure('invalid_metric', 'A text availability value is not recognized.');
  }
  if (availability === 'present') {
    if (typeof field.value !== 'string' || field.value.trim() === '' || field.value.length > 8000) {
      return failure('invalid_metric', 'A present text value is empty or too long.');
    }
    return { value: field.value, availability: 'present' };
  }
  if (availability === 'zero') return failure('invalid_metric', 'Text cannot be zero.');
  if (field.value != null) return failure('invalid_metric', 'An unavailable text value must be empty.');
  return absent(availability);
}

function permalinkMetric(field) {
  if (!field || field.availability !== 'present') {
    const availability = field && field.availability === 'unsupported' ? 'unsupported' : 'missing';
    return absent(availability);
  }
  let url;
  try {
    url = new URL(field.value);
  } catch (err) {
    return absent('missing');
  }
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  if (url.protocol !== 'https:' || !PUBLIC_HOSTS.has(host)) return absent('missing');
  const videoId = url.searchParams.get('v');
  url.search = '';
  url.hash = '';
  if (host === 'youtube.com' && url.pathname === '/watch' && videoId) url.searchParams.set('v', videoId);
  return { value: url.toString(), availability: 'present' };
}

function durationMetric(field) {
  if (!field) return absent('missing');
  const availability = field.availability;
  if (!['present', 'zero', 'missing', 'hidden', 'unsupported'].includes(availability)) {
    return failure('invalid_metric', 'A metric availability value is not recognized.');
  }
  if (field.derived === true || field.derivedFrom || field.copiedFrom) {
    return failure('fabricated_metric', 'A derived metric cannot be stored.');
  }
  if (availability === 'zero') {
    if (field.value !== 0) return failure('invalid_metric', 'A zero duration must keep the value 0.');
    return { value: 0, availability: 'zero' };
  }
  if (availability === 'present') {
    if (typeof field.value !== 'number' || !Number.isFinite(field.value) || field.value <= 0) {
      return failure('invalid_metric', 'A present duration must be a positive finite number.');
    }
    return { value: field.value, availability: 'present' };
  }
  if (field.value != null) return failure('invalid_metric', 'An unavailable duration must not carry a value.');
  return absent(availability);
}

function timestampValue(field) {
  if (!field || field.availability === 'missing' || field.availability === 'unsupported' || field.value == null) {
    const availability = field && field.availability === 'unsupported' ? 'unsupported' : 'missing';
    return { value: null, availability };
  }
  if (field.availability !== 'present') return failure('invalid_timestamp', 'A publication time is not present.');
  const date = new Date(field.value);
  if (Number.isNaN(date.getTime())) return failure('invalid_timestamp', 'A publication time is not a valid timestamp.');
  return { value: date, availability: 'present' };
}

function requireAccount(account) {
  if (!account || account.status !== 'active') return failure('account_unavailable', 'The tracked account is not active.');
  if (account.identityStatus !== 'verified' || typeof account.platformAccountId !== 'string' || account.platformAccountId === '') {
    return failure('identity_unverified', 'Persistence requires a verified platform account id.');
  }
  return { ok: true };
}

function classification(content) {
  const shorts = absent('unsupported');
  if (content.platform === 'youtube') {
    if (content.durationSeconds && content.durationSeconds.inferred === true) {
      return failure('fabricated_metric', 'Duration cannot classify a YouTube video.');
    }
    return { contentType: 'video', contentTypeAvailability: 'present', shortsClassification: shorts };
  }
  const field = content.contentType || { value: null, availability: 'missing' };
  if (field.availability === 'unsupported' || field.value === 'unsupported') {
    return { contentType: null, contentTypeAvailability: 'unsupported', shortsClassification: shorts };
  }
  if (field.availability === 'missing' || field.value == null) {
    return { contentType: null, contentTypeAvailability: 'missing', shortsClassification: shorts };
  }
  if (field.availability === 'present' && CONTENT_TYPES.includes(field.value)) {
    return { contentType: field.value, contentTypeAvailability: 'present', shortsClassification: shorts };
  }
  return failure('invalid_content_type', 'The content type is not a supported classification.');
}

function validateProfile(profile, account) {
  const accountCheck = requireAccount(account);
  if (!accountCheck.ok) return accountCheck;
  if (!profile || profile.platform !== account.platform) return failure('identity_mismatch', 'The profile platform does not match the tracked account.');
  if (!profile.platformAccountId || profile.platformAccountId.value !== account.platformAccountId) {
    return failure('identity_mismatch', 'The profile id does not match the verified account id.');
  }
  const counts = {
    followerCount: countMetric(profile.followerCount),
    followingCount: countMetric(profile.followingCount),
    subscriberCount: countMetric(profile.subscriberCount),
    contentCount: countMetric(profile.contentCount),
    totalViews: countMetric(profile.totalViews),
  };
  const invalid = Object.values(counts).find((metric) => metric.ok === false);
  if (invalid) return invalid;
  const displayName = textMetric(profile.displayName);
  const handle = textMetric(profile.handle);
  const biography = profile.platform === 'instagram' ? textMetric(profile.biography) : absent('unsupported');
  const description = profile.platform === 'youtube' ? textMetric(profile.description) : absent('unsupported');
  const texts = [displayName, handle, biography, description].find((metric) => metric.ok === false);
  if (texts) return texts;
  let visibility = absent('unsupported');
  if (profile.accountVisibility) {
    visibility = textMetric(profile.accountVisibility, 'unsupported');
    if (visibility.ok === false) return visibility;
  }
  let badge = absent('missing');
  if (profile.badgeVerified) {
    if (profile.badgeVerified.availability === 'present' && typeof profile.badgeVerified.value === 'boolean') {
      badge = { value: profile.badgeVerified.value, availability: 'present' };
    } else if (['missing', 'hidden', 'unsupported'].includes(profile.badgeVerified.availability) && profile.badgeVerified.value == null) {
      badge = absent(profile.badgeVerified.availability);
    } else {
      return failure('invalid_metric', 'The verification badge is not a boolean observation.');
    }
  }
  return {
    ok: true,
    metrics: {
      ...counts,
      displayName,
      handle,
      biography,
      description,
      accountVisibility: visibility,
      badgeVerified: badge,
    },
  };
}

function validateContent(content, account) {
  const accountCheck = requireAccount(account);
  if (!accountCheck.ok) return accountCheck;
  if (!content || content.platform !== account.platform) return failure('platform_mismatch', 'The content platform does not match the tracked account.');
  if (content.platform === 'instagram' && content.viewsAreNotPlays !== true) {
    return failure('fabricated_metric', 'Instagram views must stay independent from plays.');
  }
  if (!content.platformContentId || content.platformContentId.availability !== 'present' || typeof content.platformContentId.value !== 'string') {
    return failure('invalid_content_identity', 'Content needs a stable platform content id.');
  }
  const kind = classification(content);
  if (kind.ok === false) return kind;
  const title = content.platform === 'youtube' ? textMetric(content.title) : absent('unsupported');
  const caption = content.platform === 'instagram' ? textMetric(content.caption) : absent('unsupported');
  const description = content.platform === 'youtube' ? textMetric(content.caption) : absent('unsupported');
  const texts = [title, caption, description].find((metric) => metric.ok === false);
  if (texts) return texts;
  const published = timestampValue(content.publishedAt);
  if (published.ok === false) return published;
  const duration = durationMetric(content.durationSeconds || { value: null, availability: 'missing' });
  if (duration.ok === false) return duration;
  const metrics = {
    likeCount: countMetric(content.likeCount),
    commentCount: countMetric(content.commentCount),
    viewCount: countMetric(content.viewCount),
    playCount: countMetric(content.playCount),
    saveCount: countMetric(content.saveCount || { value: null, availability: 'unsupported' }),
    shareCount: countMetric(content.shareCount || { value: null, availability: 'unsupported' }),
    repostCount: countMetric(content.repostCount || { value: null, availability: 'unsupported' }),
  };
  const invalid = Object.values(metrics).find((metric) => metric.ok === false);
  if (invalid) return invalid;
  if (content.viewCount && content.viewCount.copiedFrom) return failure('fabricated_metric', 'Views cannot be copied from another metric.');
  const ownerField = content.platformAccountId;
  let ownerPlatformAccountId = null;
  if (ownerField && ownerField.availability === 'present') {
    if (typeof ownerField.value !== 'string' || ownerField.value === '') {
      return failure('invalid_content_identity', 'The content owner id is not a string.');
    }
    ownerPlatformAccountId = ownerField.value;
  } else if (ownerField && ownerField.value != null) {
    return failure('invalid_content_identity', 'An unavailable owner id must be empty.');
  }
  let relationship = 'appeared';
  if (ownerPlatformAccountId === account.platformAccountId) relationship = 'owned';
  else if (ownerPlatformAccountId) relationship = 'collaborator';
  return {
    ok: true,
    platformContentId: content.platformContentId.value,
    ownerPlatformAccountId,
    relationship,
    collaboratorOwned: relationship === 'collaborator',
    kind,
    title,
    caption,
    description,
    permalink: permalinkMetric(content.contentUrl),
    published,
    duration,
    metrics,
  };
}

module.exports = {
  validateProfile,
  validateContent,
};
