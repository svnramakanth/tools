\set ON_ERROR_STOP on
BEGIN;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pg_search;
CREATE SCHEMA IF NOT EXISTS semantic_source AUTHORIZATION usp_search_writer;
CREATE SCHEMA IF NOT EXISTS semantic_qa AUTHORIZATION usp_search_writer;
REVOKE ALL ON SCHEMA semantic_source, semantic_qa FROM PUBLIC;
GRANT USAGE ON SCHEMA semantic_source, semantic_qa TO usp_search_reader;
GRANT USAGE ON SCHEMA public TO usp_search_writer;
GRANT SELECT ON public.blogs, public.discourses, public.qna, public.qna_questions, public.qna_entries,
  public.series, public.content_parts, public.content_chapters, public.content_verses,
  public.books, public.miracles, public.events, public.songs, public.playlists, public."tblLyrics" TO usp_search_writer;
DO $$
BEGIN
  IF to_regclass('public.search_synonyms') IS NOT NULL THEN
    GRANT SELECT ON public.search_synonyms TO usp_search_writer, usp_search_reader;
  END IF;
  IF to_regclass('public.search_concept_graph') IS NOT NULL THEN
    GRANT SELECT ON public.search_concept_graph TO usp_search_writer, usp_search_reader;
  END IF;
END $$;
ALTER DEFAULT PRIVILEGES FOR ROLE usp_search_writer IN SCHEMA semantic_qa GRANT SELECT ON TABLES TO usp_search_reader;
SET ROLE usp_search_writer;
CREATE TABLE IF NOT EXISTS semantic_source.corpus_documents (
  document_id text PRIMARY KEY, source_group text NOT NULL, title text NOT NULL, display_text text NOT NULL,
  source_type text NOT NULL, source_table text NOT NULL, original_record_id text NOT NULL, question_context text NOT NULL,
  language text NOT NULL, author text NOT NULL, record_date text, published_on_website boolean,
  reference_only boolean NOT NULL, legacy_aliases jsonb NOT NULL, source_revision text NOT NULL,
  destination_url text NOT NULL, parent_id text NOT NULL
);
RESET ROLE;
COMMIT;
