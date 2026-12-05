/**
 * Admin section keys allowed for sectionAccess.
 * Must match frontend src/constants/adminSectionAccess.js and AdminLayout nav sectionKey.
 */
const { CRM_SECTION, CRM_MANAGER_SECTION } = require('./crm');
const { CRM_ACCESS_SECTION } = require('./crmUsers');

const ADMIN_SECTION_KEYS = [
  'dashboard',
  'funnel-analytics',
  'certified-counsellors',
  'leads',
  'iit-counselling',
  'calling-team',
  'calling-data',
  'analytics',
  'meeting-attendance',
  'iit-meet-attendance',
  'export',
  'slots',
  'training-form-responses',
  'fdp-teacher-attendance',
  'one-on-one-counseling',
  'jee-sessions',
  'lead-intelligence',
  'guidance-slot-bookings',
  'one-on-one-counselors-admin',
  'training-feedback',
  'counsellor-occupations',
  'pro-data',
  'influencer-tracking',
  'poster-downloads',
  'poster-automation',
  'pro-poster-automation',
  'assessment-results',
  'webinar-progress',
  'bulk-certificates',
  'blogs',
  'osvi-calls',
  'osvi-calls-data',
  'ai-calls',
  'iit-ai-calls-summary',
  'whatsapp-ops',
  'student-workspace',
  'student-workspace-updates',
  'student-testimonials',
  'resources',
  'settings',
  'system-prompt',
  // Registered before the admin sidebar entry. Navigation is a later phase.
  'answer-studio',
  'quora-reddit-system-prompt',
  'support-email',
  // Registered before a sidebar entry. The UGC admin lives at /ugc-admin.
  'ugc',
  CRM_SECTION,
  CRM_MANAGER_SECTION,
  CRM_ACCESS_SECTION,
];

module.exports = { ADMIN_SECTION_KEYS };
