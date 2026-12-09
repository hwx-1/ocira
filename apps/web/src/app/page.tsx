import { SiteHeader } from "@/components/SiteHeader";
import { LandingShowcase } from "@/components/LandingShowcase";
import { PricingSection } from "@/components/PricingSection";
import { SiteFooter } from "@/components/SiteFooter";

export default function HomePage() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <SiteHeader />
      <LandingShowcase />
      <PricingSection />
      <SiteFooter />
    </div>
  );
}
