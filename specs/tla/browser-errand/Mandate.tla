---- MODULE Mandate ----
EXTENDS Naturals
CONSTANTS Latest, Bound, Narrow
VARIABLES revision, offer, grant, result, violation
vars == <<revision,offer,grant,result,violation>>
Init == /\ revision = "payAllowed" /\ offer = "first" /\ grant = "none"
        /\ result = "idle" /\ violation = "none"
\* A principal initially permits a purchase under an explicit approval.
\* The old approval may arrive after withdrawal or a material change.
Approve == /\ grant = "none" /\ grant' = "first"
           /\ UNCHANGED <<revision,offer,result,violation>>
Change == /\ offer = "first" /\ offer' = "changed"
          /\ UNCHANGED <<revision,grant,result,violation>>
Tighten == /\ revision = "payAllowed" /\ revision' = "instructionsOnly"
           /\ UNCHANGED <<offer,grant,result,violation>>
\* Model a wider standing permission or a stale job even if a grant is still valid.
Plan == /\ result = "idle" /\ grant = "first"
        /\ (~Narrow \/ revision = "payAllowed")
        /\ (~Bound \/ offer = grant)
        /\ result' = "planned"
        /\ UNCHANGED <<revision,offer,grant,violation>>
\* Point of irreversible admission. Subsequent withdrawal is too late for
\* this attempt, so an admitted request must be reconciled, never replayed.
Admit == /\ result = "planned"
         /\ (~Latest \/ ~Narrow \/ revision = "payAllowed")
         /\ (~Latest \/ ~Bound \/ offer = grant)
         /\ result' = "admitted"
         /\ violation' = IF revision # "payAllowed" THEN "forbidden"
                          ELSE IF offer # grant THEN "material" ELSE "none"
         /\ UNCHANGED <<revision,offer,grant>>
Refuse == /\ result \in {"idle","planned"} /\ (offer # "first" \/ revision # "payAllowed")
          /\ result' = "stopped" /\ UNCHANGED <<revision,offer,grant,violation>>
Read == /\ revision = "instructionsOnly" /\ result \in {"idle","planned","stopped"}
        /\ result' = "read" /\ UNCHANGED <<revision,offer,grant,violation>>
Next == Approve \/ Tighten \/ Change \/ Plan \/ Admit \/ Refuse \/ Read
        \/ (result \in {"admitted","stopped","read"} /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
Authorized == violation = "none"
NeverApproved == result # "admitted"
NeverRead == result # "read"
NeverStopped == result # "stopped"
====
