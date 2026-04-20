import { z } from 'zod';

export const FilingSchema = z.object({
  submission_id: z.string(),
  proceeding_name: z.string(),
  proceeding_description: z.string(),
  filer_name: z.string().nullable(),
  author_names: z.array(z.string()),
  law_firms: z.array(z.string()),
  submission_type: z.string(),
  filing_status: z.string(),
  bureau: z.string().nullable(),
  date_submission: z.string().nullable(),
  date_received: z.string().nullable(),
  date_disseminated: z.string().nullable(),
  delegated_authority_number: z.string().nullable(),
  documents: z.array(z.object({
    filename: z.string(),
    src: z.string(),
    description: z.string().nullable(),
  })),
});
export type Filing = z.infer<typeof FilingSchema>;

export const CompanySchema = z.object({
  company_id: z.string(),
  company_name: z.string(),
  aliases: z.array(z.string()),
  primary_docket: z.string(),
  all_dockets: z.array(z.string()),
  first_filing_date: z.string().nullable(),
  latest_filing_date: z.string().nullable(),
  application_status: z.enum(['granted', 'pending', 'denied', 'withdrawn', 'revoked', 'unknown']),
  application_status_signal: z.string(),
  attorneys: z.array(z.string()),
  law_firms: z.array(z.string()),
  contact_names: z.array(z.string()),
  primary_document_urls: z.array(z.string()),
  filings: z.array(FilingSchema),
});
export type Company = z.infer<typeof CompanySchema>;

export const EnrichedSchema = z.object({
  is_active: z.boolean().nullable().describe('true if company still operates, null if no evidence found'),
  activity_signal: z.string().describe('Evidence for is_active. Cite URL or filing date. If is_active is null, explain why.'),
  industry_segment: z.enum(['UCaaS', 'CCaaS', 'CPaaS', 'Carrier', 'Reseller', 'Enterprise IT', 'Other', 'Unknown']),
  product_summary: z.string().describe('1-2 sentence description of what the company offers'),
  market_position: z.enum(['Enterprise', 'Mid-Market', 'SMB', 'Startup', 'Unknown']),
  grounding_sources: z.array(z.string()).describe('URLs cited as evidence'),
});
export type Enriched = z.infer<typeof EnrichedSchema>;

export const RelevanceSchema = z.object({
  sent_relevance: z.enum(['direct_competitor', 'partner_candidate', 'reseller_target', 'low', 'none']),
  sent_relevance_reasoning: z.string().describe('One sentence on why, referencing Sent\'s unified messaging API + carrier status moat'),
});
export type Relevance = z.infer<typeof RelevanceSchema>;

export const EnrichedCompanySchema = CompanySchema.extend(EnrichedSchema.shape).extend(RelevanceSchema.shape);
export type EnrichedCompany = z.infer<typeof EnrichedCompanySchema>;
