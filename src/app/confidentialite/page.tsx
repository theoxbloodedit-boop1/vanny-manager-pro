import type { Metadata } from "next";
import { LegalPage, Section } from "@/components/legal-page";
import { LEGAL } from "@/lib/legal";
import { whatsappLink } from "@/lib/contact";

export const metadata: Metadata = {
  title: "Confidentialité",
  description: "Quelles données VANNY garde, pourquoi, où, et vos droits.",
};

/**
 * B2 (launch audit) — Privacy policy, plain French. Framed on the DRC Code du
 * numérique (Ordonnance-loi n° 23/010 du 13 mars 2023): consent, purpose,
 * confidentiality, retention, rights, transfers abroad.
 */
export default function ConfidentialitePage() {
  return (
    <LegalPage
      title="Politique de confidentialité"
      intro="En résumé : nous gardons seulement ce qu’il faut pour faire marcher votre commerce dans VANNY. Chaque entreprise est séparée des autres. Nous ne vendons pas vos données et ne faisons pas de publicité. Vous pouvez demander une copie ou la suppression de vos données."
    >
      <Section n={1} title="Qui est responsable ?">
        <p>
          {LEGAL.entityName} est responsable des données de votre compte (votre nom, votre email
          ou numéro WhatsApp).
        </p>
        <p>
          Pour les données que <b>vous</b> saisissez sur vos propres clients et employés (noms,
          téléphones, crédits…), c’est vous, le commerçant, qui décidez : VANNY les garde et les
          traite pour vous, selon vos instructions. Informez vos clients que vous notez leurs
          informations.
        </p>
      </Section>

      <Section n={2} title="Quelles données ?">
        <ul className="list-disc space-y-1 pl-5">
          <li><b>Compte :</b> nom, email ou numéro WhatsApp, mot de passe (stocké chiffré : personne ne peut le lire, même pas nous).</li>
          <li><b>Entreprise :</b> succursales, activités, produits, prix, stock, ventes, caisse, dépenses, fournisseurs.</li>
          <li><b>Vos clients :</b> nom, téléphone, achats, crédits et paiements que vous enregistrez.</li>
          <li><b>Équipe :</b> membres, rôles, succursales, historique des affectations.</li>
          <li><b>Discussion :</b> messages, photos, messages vocaux et fichiers envoyés dans le chat.</li>
          <li><b>Technique :</b> adresse IP et type d’appareil (sécurité, lutte contre les abus), abonnement aux notifications si vous l’activez.</li>
        </ul>
        <p>
          Nous n’utilisons <b>pas</b> votre position. La caméra sert seulement quand vous prenez une
          photo ; le micro seulement pendant que vous enregistrez un message vocal.
        </p>
      </Section>

      <Section n={3} title="Pourquoi ?">
        <ul className="list-disc space-y-1 pl-5">
          <li>faire marcher le service que vous avez demandé ;</li>
          <li>protéger les comptes (connexion, détection d’abus, journaux de sécurité) ;</li>
          <li>vous aider quand vous contactez l’équipe VANNY ;</li>
          <li>gérer votre abonnement.</li>
        </ul>
        <p>Pas de vente de données. Pas de publicité. Pas d’envoi à des partenaires commerciaux.</p>
      </Section>

      <Section n={4} title="Sur quelle base ?">
        <p>
          Votre <b>consentement</b>, donné en cochant la case à l’inscription, et l’exécution du service
          que vous avez demandé, conformément au Code du numérique de la RDC (ordonnance-loi
          n° 23/010 du 13 mars 2023). Vous pouvez retirer votre consentement à tout moment : cela
          revient à arrêter le service (voir section 8).
        </p>
      </Section>

      <Section n={5} title="Où sont gardées les données ?">
        <p>
          VANNY utilise des prestataires d’hébergement professionnels : <b>Vercel</b> (l’application)
          et <b>Neon</b> (la base de données) et, si l’envoi d’emails est actif, <b>Resend</b>. Leurs
          serveurs sont situés <b>hors de la RDC</b> (notamment aux États-Unis ou en Europe). En
          cochant la case à l’inscription, vous acceptez ce transfert.
        </p>
        <p>Protections en place :</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>connexion chiffrée (HTTPS) entre votre téléphone et nos serveurs ;</li>
          <li>séparation stricte entre entreprises, contrôlée par la base de données elle-même ;</li>
          <li>mots de passe chiffrés de façon irréversible ;</li>
          <li>historiques non modifiables pour le stock, les paiements de crédits et les fichiers du chat.</li>
        </ul>
      </Section>

      <Section n={6} title="Qui peut voir vos données ?">
        <ul className="list-disc space-y-1 pl-5">
          <li>Vous, et les membres de votre équipe selon les droits que vous leur donnez.</li>
          <li>
            L’équipe VANNY, seulement pour le support ou la sécurité. Chaque consultation des données
            d’une entreprise par l’équipe est enregistrée dans un journal.
          </li>
          <li>Les autorités, uniquement sur demande légale (réquisition).</li>
        </ul>
      </Section>

      <Section n={7} title="Combien de temps ?">
        <ul className="list-disc space-y-1 pl-5">
          <li>Tant que votre compte est actif.</li>
          <li>Après l’arrêt du service et sur demande : suppression dans les 30 jours, sauf obligation légale.</li>
          <li>Journaux de sécurité : 12 mois au maximum.</li>
          <li>
            Copies de sécurité (sauvegardes) : faites chaque nuit, chiffrées, gardées 90 jours au
            maximum, puis effacées automatiquement. Elles servent seulement à réparer une panne.
          </li>
        </ul>
      </Section>

      <Section n={8} title="Vos droits">
        <p>
          Vous pouvez demander à <b>voir</b>, <b>corriger</b>, <b>recevoir une copie</b> ou{" "}
          <b>supprimer</b> vos données, ou vous opposer à un traitement. Écrivez-nous (section 11) :
          nous répondons dans un délai de 30 jours. Pour votre sécurité, nous vérifions d’abord que
          la demande vient bien de vous.
        </p>
      </Section>

      <Section n={9} title="En cas de problème de sécurité">
        <p>
          Si une fuite de données touchant vos informations se produit, nous vous prévenons
          rapidement et nous informons l’autorité compétente, comme la loi le prévoit.
        </p>
      </Section>

      <Section n={10} title="Téléphone partagé dans la boutique">
        <p>
          Quand une personne se déconnecte, l’application efface de ce téléphone les données affichées,
          pour que la personne suivante ne les voie pas. Les ventes faites sans internet restent sur le
          téléphone jusqu’à leur envoi.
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
