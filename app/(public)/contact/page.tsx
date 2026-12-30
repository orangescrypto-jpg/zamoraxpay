// app/(public)/contact/page.tsx
import { notFound } from "next/navigation"
import type { Metadata } from "next"
import { lookupSitePage, type SitePageLookup } from "@/lib/publicPageContent"
import { MarkdownContent } from "@/components/shared/MarkdownContent"
import { Breadcrumbs } from "@/components/shared/Breadcrumbs"

async function getPage(): Promise<SitePageLookup> {
  return lookupSitePage("site_pages", "contact")
}

export async function generateMetadata(): Promise<Metadata> {
  const { row: page } = await getPage()
  return { title: `${page?.title ?? "Contact Us"} - ZamoraxPay`, description: page?.meta_description }
}

export const revalidate = 60

export default async function ContactPage() {
  const { row: page, d1Failed } = await getPage()
  // A missing row 404s as designed; a D1 failure renders fallback content
  // instead of the global crash screen.
  if (!page && !d1Failed) notFound()

  return (
    <div className="bg-background">
      <Breadcrumbs
        items={[
          { label: "Home", href: "/" },
          { label: "Contact", href: "/contact" },
        ]}
      />
      <section className="relative overflow-hidden border-b border-border bg-secondary">
        <div className="pointer-events-none absolute -right-24 -top-32 h-80 w-80 rounded-full bg-primary/15 blur-3xl" aria-hidden="true" />
        <div className="container relative py-12 sm:py-16">
          <div className="max-w-3xl">
            <span className="zpx-eyebrow inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-white/80 backdrop-blur">
              <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden="true" />
              Get in touch
            </span>
            <h1 className="mt-4 text-3xl font-heading font-bold tracking-tight text-white sm:text-4xl lg:text-5xl">{page?.title ?? "Contact Us"}</h1>
            <p className="mt-3 max-w-2xl text-sm leading-7 text-white/70 sm:text-base">
              Reach a real person by email, phone, or WhatsApp. We respond during business hours, usually within a few hours.
            </p>
          </div>
        </div>
      </section>
      <div className="container max-w-3xl py-10 sm:py-14">
        <div className="zpx-card p-6 sm:p-8">
          {page ? (
            <MarkdownContent markdown={page.content_markdown} />
          ) : (
            <p className="rounded-md border border-border bg-muted/40 p-4 text-sm text-muted-foreground">
              This content is temporarily unavailable. Please refresh the page in a moment.
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
