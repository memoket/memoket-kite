# Codebook format

KITE persists symbolic memory as XML. XML is the serialization format;
`Memory.load` builds the in-memory indexes used for symbolic retrieval.

```xml
<codebook id="demo" speakers="alice bob">
  <vocab>
    <topic code="travel" status="canonical" parents="" born="" />
    <entity code="kyoto" type="place" name="Kyoto" />
  </vocab>
  <timeline>
    <session id="s1" date="2026-01-10">
      <fact id="s1F1"
            kind="plan"
            who="alice"
            conf="high"
            topics="travel"
            entities="kyoto"
            src="s1L1">Alice plans to visit Kyoto in April.</fact>
      <line id="s1L1" who="alice">I will visit Kyoto in April.</line>
    </session>
  </timeline>
</codebook>
```

`<topic>` and `<entity>` entries sit directly under `<vocab>`; the parser
reads them as flat children, so a wrapper element would be silently ignored. A
complete worked example lives at
[`examples/data/demo_codebook.xml`](../examples/data/demo_codebook.xml).

Each `<fact>` is a structured memory primitive. Important Fact attributes:

- `id`: stable fact identifier.
- `t`: event time when known; the parent unit date remains source time.
- `kind`: profile-defined fact category.
- `who`: normalized subject.
- `conf`: extraction confidence.
- `topics` and `entities`: controlled symbolic codes.
- `obj`, `place`, `event`, `dur`: optional parallel facets.
- `src`: original line IDs supporting the fact.

The root's optional `format` attribute is the codebook format version. A file
without it is format 1. KITE refuses a file with a newer format and writes
`format="1"` when it appends a session.

The format is managed by `Memory.remember` during the alpha period. Each write
holds a lock in the folder beside the file named after the full filename plus
`.kite`, such as `memory.xml.kite`, and stages the new file there before it
replaces the old one with the same permission bits and, when they give its
group other access than everyone else, the same group. The folder and its
lock take the group and other write permission of the memory file, so every
account that can write the file can take the lock; only the account that owns
the folder changes its permissions. KITE removes only its own staged copies from the folder, and
refuses a folder or lock that is a symbolic link or junction, or that belongs
to an account that could not change the file anyway, and a folder another
account keeps that lets more accounts change it than the file does. A memory file is
written at the file its path names once every symbolic link and `..` in it is
resolved. Hard links to a memory file are not supported.
Advanced research users can inspect the format through
`memoket_kite.research.Codebook`; its round-trip behavior is covered by
offline regression tests.
