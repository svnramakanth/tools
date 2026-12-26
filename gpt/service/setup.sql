-- Run as database administrator on the production Postgres database before starting usp-ask.
-- Creates a dedicated least-privilege read-only role for Datta Swami GPT (usp-ask).
-- Set the role password out-of-band before running:
--   CREATE ROLE usp_ask_reader LOGIN PASSWORD '<strong-random-password>';

GRANT USAGE ON SCHEMA semantic_qa, semantic_source TO usp_ask_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA semantic_qa TO usp_ask_reader;
GRANT SELECT ON semantic_source.usp_live_documents TO usp_ask_reader;

-- Ensure newly rebuilt/staged tables created by usp_search_writer remain readable by usp_ask_reader.
ALTER DEFAULT PRIVILEGES FOR ROLE usp_search_writer IN SCHEMA semantic_qa
  GRANT SELECT ON TABLES TO usp_ask_reader;
