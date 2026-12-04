const DEFAULT_HOSTS = [
  {
    "email": "host1@nxgen.edu",
    "passwordHash": "$2b$10$GorMOc.b5Nxv9zfzV2lkHuQ4P9t4qS6e/vZxnYcfRCile49bn4ARK"
  },
  {
    "email": "host2@nxgen.edu",
    "passwordHash": "$2b$10$vUMReRno6EJptyETzaOJzeQVaex0vhvpc8ZsEx0afNVSVfG.yt.iq"
  },
  {
    "email": "host3@nxgen.edu",
    "passwordHash": "$2b$10$KdJasiEpNV36NLMZgiLv6udEBgC6tw8bL5Hga4QuWIxePfADk1Zue"
  },
  {
    "email": "host4@nxgen.edu",
    "passwordHash": "$2b$10$iM2UbGxIUuNpyK1R3Gf7sOvu0Qt7HG6l3yqviOlJ6pkvFFDYyCZuC"
  },
  {
    "email": "host5@nxgen.edu",
    "passwordHash": "$2b$10$GMPsvwMDPoeRk2lr3kRVcOdZ8YGi/trtXlLiQWNyTJfXVK58moFem"
  },
  {
    "email": "host6@nxgen.edu",
    "passwordHash": "$2b$10$El6Fpt4FzJUSiohqJk6c2uhAUJfXGfjAkKEEuPnDTvDbsnLLUkxl6"
  },
  {
    "email": "host7@nxgen.edu",
    "passwordHash": "$2b$10$NQGB1J.CMMg9SqWBRK92a.O6oC7eDfXAdaN5CxEOyRGAsxBLn0wSS"
  },
  {
    "email": "host8@nxgen.edu",
    "passwordHash": "$2b$10$qcgwi.BDg11jtyYo7kdsLOBrGCYlfePA0hyKjR8qbHL.fbe1A.6rG"
  },
  {
    "email": "host9@nxgen.edu",
    "passwordHash": "$2b$10$lmhY3mNY/BfT3mYq1DAgyOMIUXjYn3iNoXVyxrkQWxLchUJeJ4xFy"
  },
  {
    "email": "host10@nxgen.edu",
    "passwordHash": "$2b$10$lwgUAPMDobOIC3VPIHTmIuuucAaTwVPMuuYsQmmq9ELF/x98qRKae"
  },
  {
    "email": "host11@nxgen.edu",
    "passwordHash": "$2b$10$wofxCxwekpr4JeXif7.uWu7j6XmeyXMGytsfCzgywkl2tRUnuu0Zq"
  },
  {
    "email": "host12@nxgen.edu",
    "passwordHash": "$2b$10$xUaqKzsJ3cVzc5SRRIYxa.GkNsXwRRq8kROuGmh2hlI7gyecIloFK"
  },
  {
    "email": "host13@nxgen.edu",
    "passwordHash": "$2b$10$DMyBGlt1GTt9E0iet4YkAOVvsEF9tdw0FVRNe60Fq1C7rgzBCb95K"
  },
  {
    "email": "host14@nxgen.edu",
    "passwordHash": "$2b$10$Lw1m6CJZWZToMNKqBRt1mOcA.R84nxZxOP7vWBvIZ3mXoTmJWNfRS"
  },
  {
    "email": "host15@nxgen.edu",
    "passwordHash": "$2b$10$EA.smiDFt88hfSa5oA/Fdu.cqhgjxBjBB7NLnGccL1eZfAhI8s81G"
  },
  {
    "email": "host16@nxgen.edu",
    "passwordHash": "$2b$10$WnUB.CaciC6v9K2oZPMjKeaMamQCurbvvU/uNTQ7JGHB7iozmLFWm"
  },
  {
    "email": "host17@nxgen.edu",
    "passwordHash": "$2b$10$1EgK51F9hVYfKflfwZgeLOseOr4gzb.PM3HbOgdiMHEfFSTgKJgAu"
  },
  {
    "email": "host18@nxgen.edu",
    "passwordHash": "$2b$10$3e385HmcJVpzQw47L8yS6uk8gZB8P8RmsYC40kQFIVXccp7xFgGWO"
  },
  {
    "email": "host19@nxgen.edu",
    "passwordHash": "$2b$10$I.ZJ4FATOTP2JLEw82/SQ.YOiot29i9QfYfVucGNIWmFuZnaO0Xt2"
  },
  {
    "email": "host20@nxgen.edu",
    "passwordHash": "$2b$10$R/eolReQFa2Oii0.OWX/YujWZwplE.zJ9AgSwDgQi0EBC9bzPTO5a"
  },
  {
    "email": "host21@nxgen.edu",
    "passwordHash": "$2b$10$8HutF4t1/d01jCh4JOhvV.XPnB4Hp7oM..JpMB8YpcpeFDF8k.AQS"
  },
  {
    "email": "host22@nxgen.edu",
    "passwordHash": "$2b$10$02gX.sgByJi9JuP/hh4UDuuiRFA4Jw0LhSKSdV7rtoOKO/1pFbHxC"
  },
  {
    "email": "host23@nxgen.edu",
    "passwordHash": "$2b$10$7DgqvSZWu/kfJA.qS.6UseI/eMPAg4FmKirFljQtrTebK1ZU0pnCy"
  },
  {
    "email": "host24@nxgen.edu",
    "passwordHash": "$2b$10$p86u7SX9iAj8UvdM3QEyl.s1ciaKhlnaE.W6/yjEE7RK1Mx1YTYHG"
  },
  {
    "email": "host25@nxgen.edu",
    "passwordHash": "$2b$10$TWkguKQK3jWm9o2YUHKfF.QPpkJqgNp3rr86NkYWtRm/Y9ZZ9i8c."
  },
  {
    "email": "host26@nxgen.edu",
    "passwordHash": "$2b$10$DJDzMR/QysVD5iiG.iOuA.IdSRcNrPJ0d0AnFES80ErVDaCJ2DuR."
  },
  {
    "email": "host27@nxgen.edu",
    "passwordHash": "$2b$10$JbnAGW0xszlQTsDZm4uLEefBPJFYp/60/vt7fJCenxLsZ3GsT9aHa"
  },
  {
    "email": "host28@nxgen.edu",
    "passwordHash": "$2b$10$KeHpZk/GiDg0B12x.XsZyuvE2v49bwDGIHa.Tgsljsmsuf7RAsm1O"
  },
  {
    "email": "host29@nxgen.edu",
    "passwordHash": "$2b$10$.lG6LzulpIuhl/nsamLAMuDq8r5CQwVpbrsr7mFw9D21PhwIyABTG"
  },
  {
    "email": "host30@nxgen.edu",
    "passwordHash": "$2b$10$Ga9N3OjXiHQBnW1uyEbeBO545Dvz.KIvVOuA4MpDYZ/gZkI75Qr3y"
  }
];

module.exports = { DEFAULT_HOSTS };
