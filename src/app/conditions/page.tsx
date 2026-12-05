import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage, Section } from "@/components/legal-page";
import { LEGAL } from "@/lib/legal";
import { whatsappLink } from "@/lib/contact";

export const metadata: Metadata = {
  title: "Conditions d’utilisation",
  description: "Les règles d’utilisation de VANNY MANAGER PRO, en français simple.",
};

/** B2 (launch audit) — Terms of use, plain French. */
export default function ConditionsPage() {
  return (
    <LegalPage
      title="Conditions d’utilisation"
      intro="En résumé : vos données sont à vous, nous les gardons séparées de celles des autres commerces, nous ne les vendons pas. Vous payez l’abonnement choisi, vous pouvez arrêter quand vous voulez. Lisez ci-dessous les détails."
    >
      <Section n={1} title="Le service">
        <p>
          VANNY MANAGER PRO (« VANNY ») est une application pour gérer un commerce : ventes, stock,
          caisse, crédits clients, dépenses, équipe, succursales et discussion d’équipe. Le service
          est fourni par {LEGAL.entityName}.
        </p>
        <p>
          VANNY est un outil de gestion. Ce n’est pas un logiciel comptable ou fiscal agréé : vous
          restez responsable de vos déclarations et de vérifier vos chiffres.
        </p>
      </Section>

      <Section n={2} title="Votre compte">
        <ul className="list-disc space-y-1 pl-5">
          <li>Vous donnez des informations vraies (nom, email ou numéro WhatsApp).</li>
          <li>
            Un nouveau compte peut être vérifié par l’équipe VANNY (par exemple un appel WhatsApp)
            avant de pouvoir créer une entreprise.
          </li>
          <li>
            Gardez votre mot de passe secret. L’équipe VANNY ne vous le demandera <b>jamais</b>.
            Si vous l’oubliez, utilisez « Mot de passe oublié ? ».
          </li>
          <li>
            Le propriétaire de l’entreprise décide qui fait partie de l’équipe et ce que chacun
            peut faire. Il est responsable des personnes qu’il invite.
          </li>
        </ul>
      </Section>

      <Section n={3} title="Vos données vous appartiennent">
        <p>
          Les produits, prix, ventes, clients, dépenses et messages que vous saisissez sont à vous.
          Nous les utilisons uniquement pour faire marcher le service, pour la sécurité et pour vous
          aider quand vous le demandez. Nous ne les vendons pas et nous ne faisons pas de publicité
          avec. Les détails sont dans la{" "}
          <Link href="/confidentialite" className="font-semibold text-primary underline">
            politique de confidentialité
          </Link>
          .
        </p>
      </Section>

      <Section n={4} title="Prix et paiement">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Les formules et leurs prix sont indiqués sur la page{" "}
            <Link href="/tarifs" className="font-semibold text-primary underline">Tarifs</Link> et dans l’application.
          </li>
          <li>Chaque nouvelle entreprise a 15 jours d’essai gratuit, sans engagement et sans paiement à l’avance.</li>
          <li>
            Le paiement se fait dans l’application par Mobile Money (M-Pesa, Airtel Money, Orange Money) ou
            par carte, via notre partenaire de paiement, ou selon les instructions de l’équipe VANNY. Le prix
            est fixé dans la monnaie choisie (USD ou FC), sans frais en plus.
          </li>
          <li>L’abonnement est sans engagement : vous payez le nombre de mois choisi, et vous arrêtez quand vous voulez.</li>
          <li>
            Sans paiement après la période de grâce indiquée, l’accès peut être limité. Vos données
            ne sont pas effacées pour autant : elles reviennent dès le paiement.
          </li>
          <li>Un changement de prix vous est annoncé au moins 30 jours avant.</li>
        </ul>
      </Section>

      <Section n={5} title="Utilisation correcte">
        <p>Il est interdit :</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>d’utiliser VANNY pour une fraude ou une activité illégale ;</li>
          <li>d’envoyer dans la discussion des contenus illégaux, menaçants ou harcelants ;</li>
          <li>d’essayer d’entrer dans le compte ou les données d’un autre commerce ;</li>
          <li>de gêner volontairement le fonctionnement du service.</li>
        </ul>
        <p>En cas d’abus grave, nous pouvons suspendre le compte concerné, après vous avoir prévenu sauf urgence.</p>
      </Section>

      <Section n={6} title="Disponibilité et mode hors connexion">
        <p>
          Nous faisons de notre mieux pour que VANNY marche tout le temps, mais une coupure (internet,
          maintenance, panne d’un prestataire) peut arriver.
        </p>
        <p>
          Sans internet, les ventes restent enregistrées <b>sur le téléphone</b> et partent dès que le
          réseau revient. Si le téléphone est perdu ou effacé <b>avant</b> le retour du réseau, ces ventes
          non envoyées peuvent être perdues. Reconnectez-vous régulièrement.
        </p>
      </Section>

      <Section n={7} title="Responsabilité">
        <p>
          VANNY vous aide à suivre votre activité ; les décisions restent les vôtres. Nous ne sommes pas
          responsables des pertes dues à une mauvaise saisie, à un mot de passe partagé, à un vol de
          téléphone ou à une utilisation contraire à ces conditions.
        </p>
        <p>
          Si notre responsabilité est engagée, elle est limitée au montant que vous nous avez payé
          pendant les 3 derniers mois, sauf faute grave ou disposition contraire de la loi.
        </p>
      </Section>

      <Section n={8} title="Arrêter le service">
        <ul className="list-disc space-y-1 pl-5">
          <li>Vous pouvez arrêter quand vous voulez : prévenez l’équipe VANNY.</li>
          <li>Sur demande, nous vous remettons une copie de vos données (fichier tableur).</li>
          <li>
            Sur demande, nous supprimons votre entreprise et ses données dans un délai de 30 jours,
            sauf ce que la loi nous oblige à garder.
          </li>
        </ul>
      </Section>

      <Section n={9} title="Changements de ces conditions">
        <p>
          Si nous modifions ces conditions, nous l’annonçons dans l’application au moins 15 jours
          avant. Si vous continuez à utiliser VANNY après cette date, les nouvelles conditions
          s’appliquent.
        </p>
      </Section>

      <Section n={10} title="Loi applicable et litiges">
        <p>
          Ces conditions sont soumises au droit de la République démocratique du Congo. En cas de
          désaccord, nous cherchons d’abord une solution à l’amiable. À défaut, les tribunaux
          compétents de la RDC seront saisis.
        </p>
      </Section>

      <Section n={11} title="Nous contacter">
        <p>
          Sur WhatsApp au{" "}
          <a href={whatsappLink(LEGAL.contactWhatsApp) ?? "#"} className="font-semibold text-primary underline">
            {LEGAL.contactWhatsApp}
          </a>
          , ou par email :{" "}
          <a href={`mailto:${LEGAL.contactEmail}`} className="font-semibold text-primary underline">
            {LEGAL.contactEmail}
          </a>
          .
        </p>
      </Section>
    </LegalPage>
  );
}
