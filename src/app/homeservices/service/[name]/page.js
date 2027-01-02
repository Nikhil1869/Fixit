import { formatPriceRange, getServiceByName } from "@/data/homeservices";
import { notFound } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { ArrowLeft, Clock3, CalendarDays, ShieldCheck, IndianRupee } from "lucide-react";
export default async function ServiceDetails({ params }) {
  const { name } = await params;
  const service = getServiceByName(name);
  if (!service) notFound();
  const label = service.name.replace(/([a-z])([A-Z])/g, "$1 $2");
  const priceRange = formatPriceRange(service.priceGuide);
  return (
    <main className="page-container section-space">
      <Link href="/homeservices" className="text-link mb-8">
        <ArrowLeft size={17} />
        All services
      </Link>
      <div className="detail-grid">
        <div>
          <span className="eyebrow">A little help goes a long way</span>
          <h1 className="page-title">{label}</h1>
          <p className="lead">{service.description}</p>
          <div className="detail-image">
            <Image
              src={service.image}
              alt={label}
              fill
              priority
              sizes="(max-width: 800px) 100vw, 700px"
              className="object-cover"
            />
          </div>
          <h2 className="mt-8">About the service</h2>
          <p className="subtle mt-4">
            Describe the work and agree scope, equipment, and pricing with your provider after
            acceptance. This demo schedules a one-hour visit; larger jobs may need a separate
            arrangement.
          </p>
          <section
            id="before-you-book"
            className="mt-10 space-y-5"
            aria-labelledby="before-you-book-title"
          >
            <h2 id="before-you-book-title">Before you book</h2>
            <div className="surface space-y-4">
              <div>
                <h3>How providers are checked &amp; who comes</h3>
                <p className="subtle mt-1 text-sm">
                  Providers register themselves on Fixit; this portfolio demo does not run
                  background checks, ID checks, or trade-license verification. Once a provider
                  accepts your request, you will see their username, phone number, and email address
                  on your{" "}
                  <Link className="text-link" href="/profile_cu">
                    Dashboard
                  </Link>{" "}
                  so you know who is coming before the visit and can cancel accepted visits at least
                  two hours before start.
                </p>
                <p className="subtle mt-2 text-sm">
                  <strong>How to stay safe:</strong> Call or message the provider after acceptance
                  to confirm their name, experience, and scope before letting them in; have someone
                  you trust home during the visit if you prefer; agree the price before work starts;
                  and cancel from your Dashboard if anything feels off.
                </p>
              </div>
              <div>
                <h3>Your phone number and address</h3>
                <p className="subtle mt-1 text-sm">
                  Pending requests only show the service, date, time, and city to matching
                  providers. Your name, phone number, email, and street address are shared only with
                  the provider who accepts your request.
                </p>
              </div>
              <div>
                <h3>Pricing and payment</h3>
                <p className="subtle mt-1 text-sm">
                  {priceRange && (
                    <>
                      <strong>
                        Indicative guide: {priceRange} ({service.priceGuide.unit}).
                      </strong>{" "}
                      {service.priceGuide.note}{" "}
                    </>
                  )}
                  These figures are rough estimates only, not fixed quotes. Fixit does not collect
                  payments online in this demo; agree the scope, equipment, and final price directly
                  with your assigned provider after acceptance.
                </p>
              </div>
            </div>
          </section>
        </div>
        <aside className="surface booking-summary">
          <span className="eyebrow">Plan your visit</span>
          <h2>Make time for what matters.</h2>
          <ul className="feature-list">
            {priceRange && (
              <li>
                <IndianRupee />
                <span>
                  <strong>{priceRange}</strong> · {service.priceGuide.unit} (guide)
                </span>
              </li>
            )}
            <li>
              <Clock3 /> One-hour service slot
            </li>
            <li>
              <CalendarDays /> Available times in India Standard Time
            </li>
            <li>
              <ShieldCheck /> Provider confirmation before your visit
            </li>
          </ul>
          <Link
            className="btn w-full justify-center"
            href={"/booking?service=" + encodeURIComponent(service.name)}
          >
            Schedule Now ↗
          </Link>
          <p className="subtle text-sm mt-4">
            This portfolio demo does not process payments. Agree the scope and price directly with
            your assigned provider.
          </p>
          <a className="text-link mt-3" href="#before-you-book">
            Pricing, provider checks &amp; privacy ↓
          </a>
          <details className="mt-6">
            <summary>Can I cancel?</summary>
            <p className="subtle mt-2 text-sm">
              Cancel a pending request before its start, or an accepted visit at least two hours
              before the scheduled time.
            </p>
          </details>
        </aside>
      </div>
    </main>
  );
}
