import type { Timestamp } from 'firebase/firestore';

export type Lang = 'ar' | 'fr' | 'en';
export type ThemeMode = 'light' | 'dark';
export type UserRole = 'admin' | 'site_manager';
export type UserStatus = 'active' | 'pending' | 'suspended';

export type SubscriptionPlan = 'trial' | 'annual' | 'enterprise';
export type SubscriptionStatus = 'active' | 'trial' | 'expired' | 'suspended';
export type OrgRequestStatus = 'pending' | 'approved' | 'rejected';
export type UpdateCategory = 'feature' | 'security' | 'compliance' | 'maintenance';

export type ModuleId =
  | 'platform_console'
  | 'general_dashboard'
  | 'admin_portal'
  | 'site_dashboard'
  | 'risks'
  | 'fire_safety'
  | 'incidents'
  | 'audits'
  | 'capa'
  | 'emergency'
  | 'quality'
  | 'environment'
  | 'reports';

export interface BaseDoc {
  id: string;
  ownerId: string;
  createdAt?: Timestamp | string;
  updatedAt?: Timestamp | string;
}

export interface Organization extends BaseDoc {
  name: string;
  slug: string;
  accessCode?: string;
  metricId?: string;
  adminEmail: string;
  country?: string;
  phone?: string;
  plan: SubscriptionPlan;
  subscriptionStatus: SubscriptionStatus;
  subscriptionStartsAt: string;
  subscriptionExpiresAt: string;
  maxSites: number;
  annualPriceUsd?: number;
  termsAcceptedAt?: Timestamp | string;
  termsVersion?: string;
  lastVoucherCode?: string;
}

export interface OrgDirectoryEntry {
  id: string; // secret slug
  orgId: string;
  name: string;
  slug: string;
  active: boolean;
  updatedAt?: Timestamp | string;
}

/**
 * Strictly anonymous subscription metric visible to the Platform Owner.
 * Contains ZERO organization name, email, slug, orgId, or access code.
 */
export interface TenantMetric {
  id: string;
  plan: SubscriptionPlan;
  subscriptionStatus: SubscriptionStatus;
  expiresAt: string;
  maxSites: number;
  annualPriceUsd: number;
  updatedAt?: Timestamp | string;
}

/**
 * One-time anonymous activation voucher issued by Platform Owner upon payment.
 * Contains ZERO organization identity after redemption.
 */
export interface SubscriptionVoucher {
  id: string; // secret voucher code
  plan: SubscriptionPlan;
  maxSites: number;
  durationDays: number;
  annualPriceUsd: number;
  status: 'available' | 'redeemed';
  createdAt?: Timestamp | string;
  redeemedAt?: Timestamp | string;
}

export interface PlatformUpdate {
  id: string;
  version: string;
  title: string;
  summary: string;
  category: UpdateCategory;
  publishedAt: string;
  ownerId: string;
  createdAt?: Timestamp | string;
}

/**
 * Anonymous opinion poll / alert survey broadcast by Central Administration.
 */
export interface PlatformPoll {
  id: string;
  question: string;
  options: string[];
  questionAr?: string;
  questionFr?: string;
  questionEn?: string;
  optionsAr?: string[];
  optionsFr?: string[];
  optionsEn?: string[];
  allowRating: boolean;
  allowComment: boolean;
  active: boolean;
  publishedAt: string;
  ownerId: string;
  createdAt?: Timestamp | string;
}

/**
 * Strictly anonymous poll response.
 * Contains ZERO uid, email, orgId, orgName, or slug.
 */
export interface PlatformPollResponse {
  id: string;
  pollId: string;
  optionIndex: number;
  rating?: number;
  comment?: string;
  createdAt?: Timestamp | string;
}

export interface OrgRequest {
  id: string;
  orgName: string;
  slugWanted: string;
  contactName: string;
  adminEmail: string;
  phone?: string;
  country?: string;
  expectedSites: number;
  message?: string;
  status: OrgRequestStatus;
  createdOrgId?: string;
  createdAt?: Timestamp | string;
}

export interface TenantDoc extends BaseDoc {
  orgId: string;
}

export interface UserProfile extends BaseDoc {
  orgId: string;
  email: string;
  displayName: string;
  jobTitle?: string;
  role: UserRole;
  status: UserStatus;
  siteIds: string[];
}

export interface Site extends TenantDoc {
  code: string;
  name: string;
  region: string;
  managerName?: string;
  managerEmail?: string;
  workHoursMonth?: number;
  active: boolean;
}

export type RiskCategory = 'safety' | 'health' | 'environment' | 'quality' | 'fire';
export type RiskReferenceType = 'legal' | 'recommendation';
export type RiskStatus = 'active' | 'archived';

export interface Risk extends TenantDoc {
  siteId: string;
  code: string;
  process: string;
  activity: string;
  hazardSource: string;
  potentialHazard: string;
  consequences: string;
  category: RiskCategory;
  referenceType: RiskReferenceType;
  referenceSource?: string;
  ownerName: string;
  initialSeverity: number;
  initialProbability: number;
  initialScore: number;
  controlElimination?: string;
  controlSubstitution?: string;
  controlEngineering?: string;
  controlAdministrative?: string;
  controlPpe?: string;
  residualSeverity: number;
  residualProbability: number;
  residualScore: number;
  reductionPct?: number;
  reviewDate?: string;
  reviewNote?: string;
  status: RiskStatus;
  archiveReason?: string;
}

export type RiskHistoryAction =
  | 'created'
  | 'updated'
  | 'reviewed'
  | 'capa_linked'
  | 'archived'
  | 'restored';

export interface RiskHistory extends TenantDoc {
  riskId: string;
  siteId: string;
  action: RiskHistoryAction;
  note: string;
  prevScore?: number;
  newScore: number;
  prevStatus?: string;
  newStatus: string;
  actorName: string;
}

export type FireEquipmentType =
  | 'co2'
  | 'powder'
  | 'foam'
  | 'water'
  | 'ria'
  | 'hydrant'
  | 'detector'
  | 'panel';

export type FireStatus =
  | 'compliant'
  | 'needs_maintenance'
  | 'non_compliant'
  | 'out_of_service';

export interface FireEquipment extends TenantDoc {
  siteId: string;
  code: string;
  zone: string;
  type: FireEquipmentType;
  manufacturer?: string;
  capacity?: string;
  mfgDate?: string;
  nextInspectionDate?: string;
  hydroTestDate?: string;
  status: FireStatus;
}

export interface FireInspection extends TenantDoc {
  equipmentId: string;
  equipmentCode: string;
  siteId: string;
  inspectorName: string;
  inspectedAt: string;
  pressureOk: boolean;
  sealOk: boolean;
  hoseOk: boolean;
  signageOk: boolean;
  accessOk: boolean;
  testValid: boolean;
  result: FireStatus;
  notes?: string;
  linkedCapaId?: string;
}

export type CapaSourceType =
  | 'risk'
  | 'fire'
  | 'incident'
  | 'audit'
  | 'quality'
  | 'environment'
  | 'emergency';

export type CapaActionType = 'corrective' | 'preventive';
export type CapaPriority = 'low' | 'medium' | 'high' | 'critical';
export type CapaStatus = 'open' | 'in_progress' | 'completed' | 'verified';

export interface CapaAction extends TenantDoc {
  siteId: string;
  code: string;
  sourceType: CapaSourceType;
  sourceId?: string;
  sourceRef?: string;
  actionType: CapaActionType;
  title: string;
  description: string;
  rootCause?: string;
  priority: CapaPriority;
  assigneeName: string;
  dueDate: string;
  status: CapaStatus;
  evidence?: string;
  verificationNote?: string;
  verifiedBy?: string;
  effective?: boolean;
}

export type IncidentType =
  | 'work_accident'
  | 'minor_injury'
  | 'lti'
  | 'near_miss'
  | 'stop_card';

export type IncidentStatus = 'open' | 'investigating' | 'closed';

export interface Incident extends TenantDoc {
  siteId: string;
  code: string;
  date: string;
  location: string;
  type: IncidentType;
  title: string;
  description: string;
  lostWorkDays: number;
  why1?: string;
  why2?: string;
  why3?: string;
  why4?: string;
  why5?: string;
  rootCause?: string;
  immediateAction?: string;
  status: IncidentStatus;
}

export type AuditStandard =
  | 'ISO 9001'
  | 'ISO 14001'
  | 'ISO 45001'
  | 'ISO 17025'
  | '5S'
  | 'Internal'
  | 'Regulatory';

export type AuditStatus = 'planned' | 'in_progress' | 'completed';

export interface AuditRecord extends TenantDoc {
  siteId: string;
  code: string;
  standard: AuditStandard;
  standardVersion?: string;
  auditorName: string;
  auditDate: string;
  scope: string;
  findingsCount: number;
  ncCount: number;
  scorePct: number;
  status: AuditStatus;
  notes?: string;
}

export type EmergencyPlanType = 'PII' | 'PPI' | 'evacuation' | 'fire_fighting';
export type EmergencyPlanStatus = 'active' | 'review_due' | 'archived';

export interface EmergencyPlan extends TenantDoc {
  siteId: string;
  code: string;
  title: string;
  planType: EmergencyPlanType;
  scenarios: string;
  responseTeam?: string;
  contactInfo?: string;
  resources?: string;
  nextDrillDate: string;
  status: EmergencyPlanStatus;
}

export type DrillOutcome = 'passed' | 'needs_improvement' | 'failed';

export interface EmergencyDrill extends TenantDoc {
  planId: string;
  planCode: string;
  siteId: string;
  scenario: string;
  drillDate: string;
  participantsCount: number;
  responseTimeMin: number;
  outcome: DrillOutcome;
  positives?: string;
  improvements?: string;
}

export type PdcaPhase = 'plan' | 'do' | 'check' | 'act';

export interface QualityPdca extends TenantDoc {
  siteId: string;
  code: string;
  title: string;
  phase: PdcaPhase;
  planNote?: string;
  doNote?: string;
  checkNote?: string;
  actNote?: string;
  targetMetric?: string;
  status: 'active' | 'completed';
}

export type SwotCategory = 'strength' | 'weakness' | 'opportunity' | 'threat';

export interface SwotItem extends TenantDoc {
  siteId: string;
  category: SwotCategory;
  title: string;
  description?: string;
  impact: 'low' | 'medium' | 'high';
}

export interface IshikawaAnalysis extends TenantDoc {
  siteId: string;
  problemTitle: string;
  man?: string;
  machine?: string;
  method?: string;
  material?: string;
  environment?: string;
  measurement?: string;
  conclusion?: string;
}

export interface EnvMetric extends TenantDoc {
  siteId: string;
  period: string; // YYYY-MM
  electricityKwh: number;
  waterM3: number;
  wasteTotalKg: number;
  wasteRecycledKg: number;
  wasteHazardousKg: number;
  co2EstKg?: number;
  sourceNote?: string;
}

export interface UserInvitation extends TenantDoc {
  email: string;
  displayName: string;
  role: UserRole;
  siteIds: string[];
  status: 'pending' | 'accepted' | 'revoked';
  expiresAt: string;
}

export interface BackupManifest extends TenantDoc {
  label: string;
  createdByName: string;
  totalDocs: number;
  collectionsCount: number;
  formatVersion: string;
  status?: 'creating' | 'completed' | 'failed';
  totalChunks?: number;
  expectedDocsCount?: number;
}

export interface ActivityLog extends TenantDoc {
  siteId: string;
  module: string;
  action: string;
  targetId?: string;
  summary: string;
  actorName: string;
}

export interface QhseDataBundle {
  sites: Site[];
  users: UserProfile[];
  invitations: UserInvitation[];
  risks: Risk[];
  riskHistory: RiskHistory[];
  fireEquipment: FireEquipment[];
  fireInspections: FireInspection[];
  actions: CapaAction[];
  incidents: Incident[];
  audits: AuditRecord[];
  plans: EmergencyPlan[];
  drills: EmergencyDrill[];
  qualityPdca: QualityPdca[];
  swot: SwotItem[];
  ishikawa: IshikawaAnalysis[];
  envMetrics: EnvMetric[];
  backups: BackupManifest[];
  activityLog: ActivityLog[];
}

export const BACKUP_COLLECTIONS = [
  'sites',
  'risks',
  'riskHistory',
  'fireEquipment',
  'fireInspections',
  'actions',
  'incidents',
  'audits',
  'plans',
  'drills',
  'qualityPdca',
  'envMetrics',
  'activityLog',
  'swot',
  'ishikawa',
] as const;

export type BackupCollectionName = (typeof BACKUP_COLLECTIONS)[number];
