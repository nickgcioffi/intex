let express = require('express');
let app = express();
let path = require("path");    
let bodyParser = require("body-parser");
let session = require("express-session");
let bcrypt = require("bcrypt");


// Body Parser middleware
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, "public")));

// Sets ejs as the viewer
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// Allows me to use .env files
require('dotenv').config();

// Creates a session as a middleware
app.use(session({
    secret: process.env.SESSION_SECRET || "test_secret",
    resave: false,
    saveUninitialized: false
}));

function requireLogin(req, res, next) {
    if (req.session.userID) {
        next();
    } else {
        res.redirect("/login");
    }
}

// Knex Prep
const knex = require("knex")({
    client: "pg",
    connection: {
        host: process.env.DB_HOST || "localhost",
        user: process.env.DB_USER || "postgres",
        password: process.env.DB_PASSWORD || "admin",
        database: process.env.DB_NAME || "intex",
        port: process.env.DB_PORT || 5432
    },
    // Set a specific search path, which will be handy.
    searchPath: ['public']
});

app.get('/', (req, res) => {
    res.render('public/index', {
        loggedIn: !!req.session.userID
    });
});

app.get('/about', (req, res) => {
    res.render('public/about')
});

app.get('/accountability', (req, res) => {
    res.render('public/accountability')
});

app.get('/business', (req, res) => {
    res.render('public/business')
});

app.get('/businesses', (req, res) => {
    res.render('public/businesses')
});

app.get('/contact', (req, res) => {
    res.render('public/contact')
});

app.get('/getinvolved', (req, res) => {
    res.render('public/getinvolved')
});

app.get('/impact-map', (req, res) => {
    res.render('public/impact-map')
});

app.get('/ourwork', (req, res) => {
    res.render('public/ourwork')
});

app.get('/pillar/:id', (req, res) => {
    const pillarId = req.params.id;
    res.render('public/pillar', { pillarId });
});

app.get('/university-application', (req, res) => {
    res.render('public/university-application')
});

app.get('/university-projects', (req, res) => {
    res.render('public/university-projects')
});




const port = process.env.PORT || 3000;
app.listen(port, () => console.log("Server running on port " + port));