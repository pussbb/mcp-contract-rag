CREATE TYPE "member_role" AS ENUM('reader', 'librarian');
CREATE TABLE "members" (
  "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  "email" varchar(255) NOT NULL UNIQUE,
  "display_name" varchar(100) NOT NULL,
  "role" "member_role" DEFAULT 'reader' NOT NULL,
  "token" text UNIQUE
);
CREATE TABLE "books" (
  "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  "isbn" varchar(13) NOT NULL UNIQUE,
  "title" text NOT NULL,
  "copies" integer DEFAULT 1 NOT NULL
);
CREATE TABLE "loans" (
  "id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  "book_id" integer NOT NULL REFERENCES "books"("id"),
  "member_id" integer NOT NULL REFERENCES "members"("id"),
  "due_at" timestamp with time zone NOT NULL,
  "returned_at" timestamp with time zone
);
CREATE INDEX "loans_open_idx" ON "loans" ("book_id") WHERE "returned_at" IS NULL;
